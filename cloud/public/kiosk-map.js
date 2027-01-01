import { icon, escapeHtml, cleanLabel } from "./utils.js?v=6";

let leafletLoaderPromise = null;

const LEAFLET_CSS_URL = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css";
const LEAFLET_JS_URL = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js";
export const OSM_TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const OSM_TILE_ATTRIBUTION =
    '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';

export function loadLeaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (!leafletLoaderPromise) {
        if (!document.querySelector(`link[href="${LEAFLET_CSS_URL}"]`)) {
            const link = document.createElement("link");
            link.rel = "stylesheet";
            link.href = LEAFLET_CSS_URL;
            document.head.appendChild(link);
        }

        leafletLoaderPromise = new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = LEAFLET_JS_URL;
            s.async = true;
            s.onload = () => {
                if (window.L) {
                    resolve(window.L);
                } else {
                    leafletLoaderPromise = null;
                    s.remove();
                    reject(new Error("Leaflet failed to initialize."));
                }
            };
            s.onerror = () => {
                leafletLoaderPromise = null;
                s.remove();
                reject(new Error("Could not load Leaflet."));
            };
            document.head.appendChild(s);
        });
    }
    return leafletLoaderPromise;
}

export function hasCoords(k) {
    return (
        k?.lat != null &&
        k?.lng != null &&
        Number.isFinite(Number(k.lat)) &&
        Number.isFinite(Number(k.lng))
    );
}

export function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function createKioskLocator({
    onSelectKiosk,
    showStatus = true,
    showSelectButton = true,
} = {}) {
    const section = document.getElementById("locations");
    const dirEl = document.getElementById("kiosk-directory");
    const mapEl = document.getElementById("kiosk-map");
    const fallbackEl = document.getElementById("map-fallback");
    const fallbackText = document.getElementById("map-fallback-text");
    const locateBtn = document.getElementById("locate-me-btn");

    let kiosks = [];
    let selectedId = "kiosk-01";
    let userCoords = null;
    let mapInstance = null;
    let userMarker = null;
    let markers = [];
    let mapRequested = false;
    let wantsMap = false;

    function sortedKiosks() {
        const list = [...kiosks];
        if (!userCoords) return list;
        return list.sort((a, b) => {
            const da = hasCoords(a)
                ? haversineKm(userCoords.lat, userCoords.lng, Number(a.lat), Number(a.lng))
                : 99999;
            const db = hasCoords(b)
                ? haversineKm(userCoords.lat, userCoords.lng, Number(b.lat), Number(b.lng))
                : 99999;
            return da - db;
        });
    }

    function renderDirectory() {
        if (!dirEl) return;
        const list = sortedKiosks();
        if (!list.length) {
            dirEl.innerHTML = `<div class="kiosk-dir-empty">No active kiosks registered yet.</div>`;
            return;
        }

        dirEl.innerHTML = list
            .map((k) => {
                const isSel = k.kiosk_id === selectedId;
                const distBadge =
                    userCoords && hasCoords(k)
                        ? `<span class="kiosk-dist-tag">${haversineKm(userCoords.lat, userCoords.lng, Number(k.lat), Number(k.lng)).toFixed(1)} km</span>`
                        : "";
                const dirUrl = hasCoords(k)
                    ? `https://www.google.com/maps/dir/?api=1&destination=${Number(k.lat)},${Number(k.lng)}`
                    : null;

                const statusHtml = showStatus
                    ? `<span class="kiosk-dir-badge ${k.online ? "online" : "offline"}">
                            ${icon("status-dot", "icon-status")}
                            <span>${k.online ? "Online" : "Offline"}</span>
                       </span>`
                    : "";

                const selectBtnHtml = showSelectButton
                    ? `<button type="button" class="kiosk-dir-btn ${isSel ? "active-unit" : ""}" data-select-kiosk="${escapeHtml(k.kiosk_id)}">
                            ${isSel ? `${icon("check")}<span>Active Unit</span>` : `<span>Select Unit</span>`}
                       </button>`
                    : "";

                const dirLinkCls = showSelectButton ? "kiosk-dir-link" : "kiosk-dir-link kiosk-dir-link-full";

                return `
                    <div class="kiosk-dir-card ${isSel ? "selected" : ""}" data-kiosk-card="${escapeHtml(k.kiosk_id)}">
                        <div class="kiosk-dir-top">
                            <div class="kiosk-dir-name">${escapeHtml(k.name)}</div>
                            ${statusHtml}
                        </div>
                        <div class="kiosk-dir-meta">
                            <div class="kiosk-meta-line">
                                ${icon("map-pin")}
                                <span>${escapeHtml(cleanLabel(k.location_label))}</span>
                                ${distBadge}
                            </div>
                            ${k.address ? `<div class="kiosk-meta-address">${escapeHtml(k.address)}</div>` : ""}
                            <div class="kiosk-meta-line">
                                ${icon("clock")}
                                <span>${escapeHtml(cleanLabel(k.hours))}</span>
                            </div>
                        </div>
                        ${(selectBtnHtml || dirUrl) ? `
                        <div class="kiosk-dir-actions">
                            ${selectBtnHtml}
                            ${dirUrl ? `<a class="${dirLinkCls}" href="${dirUrl}" target="_blank" rel="noopener"><span>Directions</span>${icon("arrow-up-right")}</a>` : ""}
                        </div>` : ""}
                    </div>
                `;
            })
            .join("");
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

    function renderMarkers({ fit = false } = {}) {
        markers.forEach((m) => m.remove());
        markers = [];
        if (!mapInstance || !window.L) return;

        const L = window.L;
        const bounds = L.latLngBounds([]);
        let validCount = 0;
        let singlePos = null;

        kiosks.forEach((k) => {
            if (!hasCoords(k)) return;
            const pos = [Number(k.lat), Number(k.lng)];
            validCount++;
            singlePos = pos;
            bounds.extend(pos);

            const isSel = k.kiosk_id === selectedId;
            const pinStatusClass = showStatus ? (k.online ? "online" : "offline") : "";
            const pinIcon = showStatus ? icon("status-dot", "icon-status") : icon("map-pin", "icon-sm");
            const pinHtml = `
                <div class="qopy-pin-anchor">
                    <div class="qopy-map-pin ${pinStatusClass} ${isSel ? "selected" : ""}">
                        ${pinIcon}
                        <span>${escapeHtml(k.name)}</span>
                    </div>
                </div>
            `;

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

            marker.on("click", () => {
                select(k.kiosk_id);
            });
            markers.push(marker);
        });

        renderUserMarker();

        if (fit) {
            if (validCount > 1) {
                mapInstance.fitBounds(bounds, { padding: [64, 64], maxZoom: 16 });
            } else if (validCount === 1 && singlePos) {
                mapInstance.setView(singlePos, 16);
            }
        }
    }

    async function ensureMapLoaded() {
        wantsMap = true;
        if (mapRequested || !mapEl) return;
        mapRequested = true;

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
                zoomControl: true,
                scrollWheelZoom: false,
            });

            L.tileLayer(OSM_TILE_URL, {
                maxZoom: 19,
                attribution: OSM_TILE_ATTRIBUTION,
            }).addTo(mapInstance);

            fallbackEl?.classList.add("hidden");
            renderMarkers({ fit: true });

            requestAnimationFrame(() => mapInstance?.invalidateSize());
            if ("ResizeObserver" in window) {
                let resizeRaf = 0;
                new ResizeObserver(() => {
                    if (resizeRaf) return;
                    resizeRaf = requestAnimationFrame(() => {
                        resizeRaf = 0;
                        mapInstance?.invalidateSize();
                    });
                }).observe(mapEl);
            }
        } catch {
            mapRequested = false;
            if (fallbackText) {
                fallbackText.textContent = "Could not load the interactive map. Select any kiosk from the list instead.";
            }
        }
    }

    function panToSelected() {
        if (!mapInstance) return;
        const target = kiosks.find((k) => k.kiosk_id === selectedId);
        if (hasCoords(target)) {
            mapInstance.setView([Number(target.lat), Number(target.lng)], 16, { animate: true });
        }
        renderMarkers({ fit: false });
    }

    function select(id) {
        selectedId = id;
        renderDirectory();
        panToSelected();
        const chosen = kiosks.find((k) => k.kiosk_id === id);
        if (chosen && onSelectKiosk) onSelectKiosk(chosen);
    }

    dirEl?.addEventListener("click", (e) => {
        if (e.target.closest("a")) return;
        const btn = e.target.closest("button[data-select-kiosk]");
        if (btn) {
            select(btn.dataset.selectKiosk);
            return;
        }
        const card = e.target.closest("[data-kiosk-card]");
        if (card) select(card.dataset.kioskCard);
    });

    locateBtn?.addEventListener("click", () => {
        if (!navigator.geolocation) return;
        locateBtn.disabled = true;
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                userCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
                renderDirectory();
                renderUserMarker();
                locateBtn.disabled = false;
            },
            () => {
                locateBtn.disabled = false;
            },
            { timeout: 6000 }
        );
    });

    if (section && "IntersectionObserver" in window) {
        new IntersectionObserver(
            (entries, obs) => {
                if (entries[0]?.isIntersecting) {
                    obs.disconnect();
                    ensureMapLoaded();
                }
            },
            { rootMargin: "250px 0px" }
        ).observe(section);
    }

    return {
        setData(list, activeId) {
            kiosks = list || [];
            selectedId = activeId;
            renderDirectory();
            if (mapInstance) {
                renderMarkers({ fit: true });
            } else if (wantsMap) {
                ensureMapLoaded();
            }
        },
        openAndLoad() {
            ensureMapLoaded();
            section?.scrollIntoView({ behavior: "smooth", block: "start" });
        },
    };
}
