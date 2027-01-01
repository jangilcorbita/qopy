const draft = { job_type: 'pdf', color_mode: 'bw', paper_size: 'a4', copies: 1 };
let inLocalWizard = false;
let lastUploadQr = '';
let lastPaymentQr = '';
let activePayMethod = null;
let overwriteOnNextDigit = false;
let pinBuffer = '';

let currentScreen = 'home';
let lastActivityAt = Date.now();
let loadPaperIsCloud = false;
let walkinCancelArmed = false;
let lastStateVersion = null;
let isDryRun = false;
let printerHealthy = true;
let printerWarning = '';

let wizardBusy = false;
let payMethodBusy = false;
let confirmBusy = false;
let resetBusy = false;
let pollBusy = false;

let printActionBusy = false;
let pauseRequested = false;
let pausedCanReleasePin = false;
let pausedCancelArmed = false;
const PAUSED_IDLE_MS = 300_000;

const IDLE_TIMEOUT_MS = 180_000;
const LOAD_PAPER_CLOUD_IDLE_MS = 300_000;
const AUTO_RESET_SCREENS = new Set(['pin_entry', 'step_color', 'step_size', 'step_copies', 'print_qr', 'payment']);

const STATUS_META = {
    home: { label: 'Ready', tone: 'is-done' },
    pin_entry: { label: 'Redeem PIN', tone: 'is-active' },
    step_color: { label: 'Configuring', tone: 'is-active' },
    step_size: { label: 'Configuring', tone: 'is-active' },
    step_copies: { label: 'Configuring', tone: 'is-active' },
    print_qr: { label: 'Waiting for PDF', tone: 'is-active' },
    payment: { label: 'Waiting for Payment', tone: 'is-active' },
    load_paper: { label: 'Load Paper', tone: 'is-done' },
    printing: { label: 'Printing…', tone: 'is-active' },
    done: { label: 'Complete', tone: 'is-done' },
    error: { label: 'Error', tone: 'is-error' },
    print_paused: { label: 'Print Paused', tone: 'is-error' },
};

const $ = (id) => document.getElementById(id);

['pointerdown', 'touchstart', 'keydown'].forEach((evt) => {
    document.addEventListener(evt, () => { lastActivityAt = Date.now(); }, { passive: true });
});

function syncHomeCardsAvailability() {
    const blocked = !printerHealthy;
    document.querySelectorAll('#screen-home .home-card').forEach((card) => {
        card.classList.toggle('is-disabled', blocked);
        card.setAttribute('aria-disabled', String(blocked));
        card.querySelectorAll('button').forEach((btn) => {
            btn.disabled = blocked;
        });
    });
}

function showScreen(name) {
    const el = $(`screen-${name}`);
    const alreadyActive = name === currentScreen && el && el.classList.contains('active');

    if (!alreadyActive) {
        if (name !== currentScreen) {
            currentScreen = name;
            lastActivityAt = Date.now();
            walkinCancelArmed = false;
            pausedCancelArmed = false;
        }
        document.querySelectorAll('.screen.active').forEach((s) => {
            if (s !== el) s.classList.remove('active');
        });
        if (el) el.classList.add('active');
    }

    const pill = $('kiosk-status-pill');
    if (pill) {
        const meta = STATUS_META[name] || STATUS_META.home;
        const label = isDryRun ? `${meta.label} · DRY RUN` : meta.label;
        const nextClass = `status-pill ${meta.tone}`;
        if (pill.innerText !== label) pill.innerText = label;
        if (pill.className !== nextClass) pill.className = nextClass;
    }
}

// Mode-specific pricing labels
function updateColorStepCopy() {
    const isCopy = draft.job_type === 'photocopy';
    const kicker = $('color-mode-kicker');
    const bwRate = $('rate-bw');
    const colorRate = $('rate-color');

    if (kicker) {
        kicker.textContent = isCopy
            ? 'PHOTOCOPY · FLAT RATE PER COPY'
            : 'PRINT PDF · INK-BASED PRICING';
    }
    if (bwRate) {
        bwRate.innerHTML = isCopy
            ? '<strong>₱3</strong> Short / A4 · <strong>₱4</strong> Long'
            : '<strong>₱2-₱5</strong> / page · by ink';
    }
    if (colorRate) {
        colorRate.innerHTML = isCopy
            ? '<strong>₱6</strong> Short / A4 · <strong>₱8</strong> Long'
            : '<strong>₱5-₱12</strong> / page · by ink';
    }
}

function updateSizeStepCopy() {
    const isCopy = draft.job_type === 'photocopy';
    const isColor = draft.color_mode === 'color';
    const kicker = $('size-mode-kicker');
    const shortEl = $('rate-size-short');
    const a4El = $('rate-size-a4');
    const longEl = $('rate-size-long');

    if (kicker) {
        kicker.textContent = `${isCopy ? 'PHOTOCOPY' : 'PRINT PDF'} · ${isColor ? 'FULL COLOR' : 'BLACK AND WHITE'}`;
    }

    if (isCopy) {
        const std = isColor ? '₱6' : '₱3';
        const lng = isColor ? '₱8' : '₱4';
        if (shortEl) shortEl.innerHTML = `<strong>${std}</strong> / copy`;
        if (a4El) a4El.innerHTML = `<strong>${std}</strong> / copy`;
        if (longEl) longEl.innerHTML = `<strong>${lng}</strong> / copy`;
    } else if (isColor) {
        if (shortEl) shortEl.innerHTML = 'Light <strong>₱5</strong> · Heavy <strong>₱10</strong>';
        if (a4El) a4El.innerHTML = 'Light <strong>₱5</strong> · Heavy <strong>₱10</strong>';
        if (longEl) longEl.innerHTML = 'Light <strong>₱7</strong> · Heavy <strong>₱12</strong>';
    } else {
        if (shortEl) shortEl.innerHTML = 'Light <strong>₱2</strong> · Heavy <strong>₱4</strong>';
        if (a4El) a4El.innerHTML = 'Light <strong>₱2</strong> · Heavy <strong>₱4</strong>';
        if (longEl) longEl.innerHTML = 'Light <strong>₱3</strong> · Heavy <strong>₱5</strong>';
    }
}

// PIN ENTRY (6-slot display)
function renderPin() {
    const slots = document.querySelectorAll('#pin-slots .pin-slot');
    slots.forEach((slot, idx) => {
        const ch = pinBuffer[idx] || '';
        slot.textContent = ch;
        slot.classList.toggle('filled', Boolean(ch));
        slot.classList.toggle('current', idx === pinBuffer.length && pinBuffer.length < 6);
    });
}

function openPinScreen() {
    if (!printerHealthy) return;
    pinBuffer = '';
    $('pin-error').style.display = 'none';
    renderPin();
    inLocalWizard = true;
    showScreen('pin_entry');
}

function pinDigit(d) {
    if (pinBuffer.length < 6) {
        pinBuffer += d;
        $('pin-error').style.display = 'none';
        renderPin();
    }
}

function pinBack() {
    pinBuffer = pinBuffer.slice(0, -1);
    renderPin();
}

function pinClear() {
    pinBuffer = '';
    $('pin-error').style.display = 'none';
    renderPin();
}

async function submitPin() {
    const errEl = $('pin-error');
    const btn = $('pin-submit-btn');
    errEl.style.display = 'none';

    if (pinBuffer.length !== 6) {
        errEl.innerText = 'Enter all 6 digits of your PIN.';
        errEl.style.display = 'block';
        return;
    }

    btn.disabled = true;
    try {
        const res = await fetch('/api/pin/redeem', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: pinBuffer }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            errEl.innerText = data.error || 'Invalid PIN.';
            errEl.style.display = 'block';
            return;
        }
        inLocalWizard = false;
        syncUI(data);
    } catch {
        errEl.innerText = 'Connection error. Please try again.';
        errEl.style.display = 'block';
    } finally {
        btn.disabled = false;
    }
}

// COPIES NUMPAD
function showCopyError(msg) {
    const errEl = $('copy-error');
    const inputEl = $('copy-count');
    errEl.innerText = msg || '';
    errEl.style.display = msg ? 'block' : 'none';
    inputEl.style.borderColor = msg ? '#ef4444' : '';
}

function handleCopiesInput(val) {
    overwriteOnNextDigit = false;
    const trimmed = String(val).trim();
    if (!trimmed) { showCopyError('Enter a whole number between 1 and 500.'); return false; }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed)) { showCopyError('Decimals are not allowed.'); return false; }
    if (parsed < 1) { showCopyError('Minimum is 1 copy.'); return false; }
    if (parsed > 500) { showCopyError('Maximum allowed is 500 copies.'); return false; }
    draft.copies = parsed;
    showCopyError('');
    return true;
}

function setCopiesInput(val, overwriteNext = false) {
    $('copy-count').value = val;
    overwriteOnNextDigit = handleCopiesInput(val) && overwriteNext;
}

function pressDigit(digit) {
    const currentStr = String($('copy-count').value).trim();
    if (overwriteOnNextDigit || !currentStr || currentStr === '0') {
        setCopiesInput(digit, false);
        return;
    }
    const candidate = Number(`${currentStr}${digit}`);
    if (candidate > 500) { showCopyError('Maximum allowed is 500 copies.'); return; }
    setCopiesInput(candidate, false);
}

function backspaceCopies() {
    const currentStr = String($('copy-count').value).trim();
    overwriteOnNextDigit = false;
    if (currentStr.length <= 1) {
        $('copy-count').value = '';
        showCopyError('Enter a whole number between 1 and 500.');
        return;
    }
    setCopiesInput(Number(currentStr.slice(0, -1)), false);
}

function clearCopies() {
    $('copy-count').value = '';
    overwriteOnNextDigit = false;
    showCopyError('Enter a whole number between 1 and 500.');
}

// WIZARD
function startWizard(jobType) {
    if (!printerHealthy) return;
    draft.job_type = jobType;
    setCopiesInput(1, true);
    updateColorStepCopy();
    inLocalWizard = true;
    showScreen('step_color');
}

function pickColor(mode) {
    draft.color_mode = mode;
    updateSizeStepCopy();
    showScreen('step_size');
}

function pickSize(size) {
    draft.paper_size = size;
    setCopiesInput(1, true);
    showScreen('step_copies');
}

function changeCopies(delta) {
    const cur = Number.isInteger(Number(draft.copies)) ? draft.copies : 1;
    setCopiesInput(Math.max(1, Math.min(500, cur + delta)), true);
}

async function finishWizard() {
    if (wizardBusy || !handleCopiesInput($('copy-count').value)) return;
    wizardBusy = true;
    try {
        const res = await fetch('/api/configure', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(draft),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            showCopyError(data.error || 'Could not start job. Please try again.');
            return;
        }
        inLocalWizard = false;
        syncUI(data);
    } catch {
        showCopyError('Connection error. Please try again.');
    } finally {
        wizardBusy = false;
    }
}

async function selectPayMethod(method) {
    if (payMethodBusy || (activePayMethod === method && lastPaymentQr)) return;
    payMethodBusy = true;
    const errEl = $('pay-webhook-error');
    errEl.style.display = 'none';

    $('btn-pay-gcash').classList.toggle('active', method === 'gcash');
    $('btn-pay-bank').classList.toggle('active', method === 'bank');

    try {
        const res = await fetch('/api/payment/method', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            errEl.innerText = data.error || 'Could not generate QR code.';
            errEl.style.display = 'block';
            $('btn-pay-gcash').classList.toggle('active', activePayMethod === 'gcash');
            $('btn-pay-bank').classList.toggle('active', activePayMethod === 'bank');
            return;
        }
        syncUI(data);
    } catch {
        errEl.innerText = 'Connection error. Please try again.';
        errEl.style.display = 'block';
        $('btn-pay-gcash').classList.toggle('active', activePayMethod === 'gcash');
        $('btn-pay-bank').classList.toggle('active', activePayMethod === 'bank');
    } finally {
        payMethodBusy = false;
    }
}

async function confirmPrint() {
    if (confirmBusy) return;
    confirmBusy = true;
    try {
        const res = await fetch('/api/print/confirm', { method: 'POST' });
        if (res.ok) syncUI(await res.json());
    } catch { }
    finally {
        confirmBusy = false;
    }
}

const PAUSE_TITLES = {
    jam: 'Paper Jam Detected',
    media_empty: 'Printer Out of Paper',
    ink: 'Ink or Maintenance Alert',
    cover: 'Printer Cover Open',
    offline: 'Printer Disconnected',
    power_loss: 'Kiosk Restarted Mid-Job',
    user_paused: 'Print Paused',
    cancelled: 'Print Job Cancelled',
    stalled: 'Printer Not Responding',
    paused: 'Printer Queue Paused',
    error: 'Printer Error',
};

async function pauseActivePrint() {
    if (printActionBusy) return;
    printActionBusy = true;
    const btn = $('btn-pause-print');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/print/pause', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: pauseRequested }),
        });
        if (res.ok) syncUI(await res.json());
    } catch { }
    finally {
        printActionBusy = false;
        if (btn) btn.disabled = false;
    }
}

async function resumePausedJob() {
    if (printActionBusy) return;
    printActionBusy = true;
    const errEl = $('paused-error');
    if (errEl) errEl.style.display = 'none';
    try {
        const res = await fetch('/api/print/resume', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (errEl) {
                errEl.innerText = data.error || 'Could not resume print.';
                errEl.style.display = 'block';
            }
            return;
        }
        syncUI(data);
    } catch {
        if (errEl) {
            errEl.innerText = 'Connection error. Please try again.';
            errEl.style.display = 'block';
        }
    } finally {
        printActionBusy = false;
    }
}

async function cancelPausedJob() {
    const btn = $('btn-paused-cancel');
    if (!pausedCanReleasePin && !pausedCancelArmed) {
        pausedCancelArmed = true;
        if (btn) btn.innerText = 'Tap Again to End Job';
        setTimeout(() => {
            pausedCancelArmed = false;
            if (btn && !pausedCanReleasePin) btn.innerText = 'End Job';
        }, 4000);
        return;
    }
    pausedCancelArmed = false;
    await resetKiosk();
}

async function cancelLoadPaper() {
    const cancelBtn = $('load-cancel-btn');
    if (!loadPaperIsCloud && !walkinCancelArmed) {
        walkinCancelArmed = true;
        if (cancelBtn) cancelBtn.innerText = 'Tap Again to Cancel';
        setTimeout(() => {
            walkinCancelArmed = false;
            if (cancelBtn && !loadPaperIsCloud) cancelBtn.innerText = 'Cancel';
        }, 4000);
        return;
    }
    walkinCancelArmed = false;
    await resetKiosk();
}

async function resetKiosk() {
    if (resetBusy) return;
    resetBusy = true;
    inLocalWizard = false;
    lastUploadQr = '';
    lastPaymentQr = '';
    activePayMethod = null;
    loadPaperIsCloud = false;
    walkinCancelArmed = false;
    pausedCancelArmed = false;
    pauseRequested = false;
    lastStateVersion = null;
    try {
        const res = await fetch('/api/reset', { method: 'POST' });
        if (res.ok) syncUI(await res.json());
    } catch { }
    finally {
        resetBusy = false;
    }
}

function renderPayment(state) {
    const due = Number(state.amount_due) || 0;
    const method = state.payment_method || null;
    const payable = Number(state.payable_amount) || due;
    activePayMethod = method;

    const dryBanner = $('pay-dry-run-banner');
    if (dryBanner) dryBanner.style.display = state.dry_run ? 'block' : 'none';

    $('pay-amount').innerText = due.toFixed(2);
    $('pay-summary').innerText = state.status_text;
    $('gcash-required-label').innerText = due.toFixed(2);
    $('btn-pay-gcash').classList.toggle('active', method === 'gcash');
    $('btn-pay-bank').classList.toggle('active', method === 'bank');

    $('pay-choose-hint').style.display = method ? 'none' : 'block';
    $('pay-gcash-panel').style.display = method === 'gcash' ? 'block' : 'none';
    $('pay-bank-panel').style.display = method === 'bank' ? 'block' : 'none';
    $('pay-qr-placeholder').style.display = method ? 'none' : 'flex';

    const qrImg = $('pay-qr-img');
    const qrLabel = $('pay-qr-label');
    if (method && state.payment_qr) {
        if (state.payment_qr !== lastPaymentQr) {
            lastPaymentQr = state.payment_qr;
            qrImg.src = state.payment_qr;
        }
        qrImg.style.display = 'block';
        qrLabel.style.display = 'block';
        if (method === 'bank') {
            $('bank-charge-amount').innerText = payable.toFixed(2);
            qrLabel.innerText = `Bank Transfer QR · ₱${payable.toFixed(2)}`;
        } else {
            qrLabel.innerText = 'GCash Merchant QR · Enter exact amount';
        }
    } else {
        lastPaymentQr = '';
        qrImg.style.display = 'none';
        qrLabel.style.display = 'none';
    }

    const errEl = $('pay-webhook-error');
    errEl.innerText = state.payment_error || '';
    errEl.style.display = state.payment_error ? 'block' : 'none';
}

function syncUI(state) {
    if (inLocalWizard) return;
    if (typeof state.state_version === 'number') {
        lastStateVersion = state.state_version;
    }
    isDryRun = Boolean(state.dry_run);
    printerHealthy = state.printer_healthy !== false;
    printerWarning = String(state.printer_warning || '');
    syncHomeCardsAvailability();

    const homeBanner = $('home-printer-banner');
    if (homeBanner) {
        const showWarn = state.screen === 'home' && !printerHealthy;
        homeBanner.style.display = showWarn ? 'block' : 'none';
        homeBanner.innerText = showWarn ? `Printer Attention: ${printerWarning || 'Check printer'}` : '';
    }

    if (state.screen === 'print_qr') {
        $('qr-summary').innerText = state.status_text;
        if (state.upload_qr && state.upload_qr !== lastUploadQr) {
            lastUploadQr = state.upload_qr;
            $('upload-qr-img').src = state.upload_qr;
        }
    } else if (state.screen === 'payment') {
        renderPayment(state);
    } else if (state.screen === 'load_paper') {
        loadPaperIsCloud = Boolean(state.cloud_order_id);
        const loadDryBanner = $('load-dry-run-banner');
        if (loadDryBanner) loadDryBanner.style.display = state.dry_run ? 'block' : 'none';
        $('load-sheets').innerText = state.sheets_needed;
        $('load-size').innerText = state.paper_size.toUpperCase();
        $('load-extra').innerText =
            state.job_type === 'photocopy'
                ? 'Ensure your document is face-down on the scanner glass before tapping Start.'
                : 'Align the paper guides snugly against the edges of the paper.';
        const cancelBtn = $('load-cancel-btn');
        if (cancelBtn && !walkinCancelArmed) {
            cancelBtn.innerText = loadPaperIsCloud ? 'Cancel and Keep PIN' : 'Cancel';
        }
    } else if (state.screen === 'printing') {
        pauseRequested = Boolean(state.pause_requested);
        $('printing-text').innerText = state.status_text;
        const pauseBtn = $('btn-pause-print');
        if (pauseBtn) {
            pauseBtn.innerText = pauseRequested
                ? 'Force Stop Now'
                : 'Pause After Current Page';
        }
    } else if (state.screen === 'print_paused') {
        pauseRequested = false;
        const pages = Math.max(1, Number(state.pages) || 1);
        const totalSheets = Math.max(1, Number(state.total_sheets) || (pages * (Number(state.copies) || 1)));
        const printedSheets = Math.max(0, Math.min(totalSheets, Number(state.next_sheet_index) || 0));
        pausedCanReleasePin = Boolean(state.can_release_pin);
        $('paused-title').innerText = PAUSE_TITLES[state.print_issue_code] || 'Printer Needs Attention';
        $('paused-detail').innerText = state.print_issue_detail || state.status_text || 'Check the printer and try again.';
        const progress = totalSheets > 1 ? ` · ${printedSheets}/${totalSheets} printed` : '';
        $('paused-meta').innerText =
            `${state.job_type === 'photocopy' ? 'Photocopy' : 'PDF'} · ${pages}p × ${state.copies} · ${String(state.paper_size || 'a4').toUpperCase()}${progress}`;
        $('btn-paused-resume').style.display = state.can_resume_cups ? 'inline-flex' : 'none';
        if (!pausedCancelArmed) {
            $('btn-paused-cancel').innerText = pausedCanReleasePin ? 'Cancel and Keep PIN' : 'End Job';
        }
        $('paused-error').style.display = 'none';
    } else if (state.screen === 'done') {
        $('done-text').innerText = state.status_text;
    } else if (state.screen === 'error') {
        $('error-text').innerText = state.status_text;
        const errDry = $('error-dry-run-note');
        if (errDry) errDry.style.display = state.dry_run ? 'block' : 'none';
    }
    showScreen(state.screen);
}

async function pollState() {
    if (inLocalWizard || pollBusy) return;
    pollBusy = true;
    try {
        const url = lastStateVersion !== null ? `/api/state?v=${lastStateVersion}` : '/api/state';
        const res = await fetch(url);
        if (res.status === 204) return;
        if (res.ok) syncUI(await res.json());
    } catch { }
    finally {
        pollBusy = false;
    }
}

pollState();
setInterval(pollState, 1500);

setInterval(() => {
    if (resetBusy || confirmBusy || wizardBusy) return;
    const idleMs = Date.now() - lastActivityAt;
    if (AUTO_RESET_SCREENS.has(currentScreen) && idleMs >= IDLE_TIMEOUT_MS) {
        resetKiosk();
    } else if (currentScreen === 'load_paper' && loadPaperIsCloud && idleMs >= LOAD_PAPER_CLOUD_IDLE_MS) {
        resetKiosk();
    } else if (currentScreen === 'print_paused' && idleMs >= PAUSED_IDLE_MS) {
        resetKiosk();
    }
}, 5000);