// Speaking a todo: one tap on the header mic, one sentence, one new row on the
// current page. Uses the browser's own speech recognition, so no service of ours
// is involved — but the browser may send the audio to its vendor (Google for
// Chrome, Apple for Safari), which the panel says while it listens.

import { auth } from './firebase.js';
import { addTodo, getTodayEpoch } from './todoService.js';
import { currentPage } from './store.js';
import { recordChange } from './history.js';
import { showToast } from './feedback.js';
import { t, getLang } from './i18n.js';

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;

// On iPhones an installed web app can sit there listening without ever sending a
// result or an error (WebKit bug 321436), so silence needs its own way out
const NO_RESULT_MS = 10000;
const PERMISSION_MS = 60000; // the first use waits for the permission prompt
const PAUSE_MS = 2500;
const END_GRACE_MS = 2000;
const MAX_TEXT = 10000;

const ERROR_KEYS = {
    'not-allowed': 'voice_err_denied',
    'no-speech': 'voice_err_nothing',
    'network': 'voice_err_network',
    'audio-capture': 'voice_err_denied',
};

let session = null; // { rec, page, text, timer }

function recognitionLang() {
    // Without an explicit choice the app is English, the speaker may well not be
    if (!localStorage.getItem('todo-lang')) return navigator.language || 'en-US';
    return getLang() === 'de' ? 'de-DE' : 'en-US';
}

function start() {
    // The row being edited would block the re-render on touch devices
    if (document.activeElement?.classList.contains('todo-input')) document.activeElement.blur();

    const rec = new Recognition();
    rec.lang = recognitionLang();
    rec.interimResults = true;
    rec.continuous = false;
    const own = session = { rec, page: currentPage, text: '', timer: null };

    rec.onstart = () => {
        if (session === own && !own.text) arm(own, NO_RESULT_MS, () => fail(own, 'voice_err_unavailable'));
    };
    rec.onresult = (e) => {
        if (session !== own) return;
        own.text = [...e.results].map(r => r[0].transcript).join('').trim();
        showPanel(own.text);
        arm(own, PAUSE_MS, () => stop(own));
    };
    rec.onerror = (e) => {
        if (session !== own || e.error === 'aborted') return;
        // Whatever was understood before the error is still worth keeping
        if (own.text) finish(own);
        else fail(own, ERROR_KEYS[e.error] || 'voice_err_unavailable');
    };
    rec.onend = () => finish(own);

    try {
        rec.start();
    } catch (e) {
        console.error('voice:', e);
        fail(own, 'voice_err_unavailable');
        return;
    }
    showPanel('');
    arm(own, PERMISSION_MS, () => fail(own, 'voice_err_unavailable'));
}

function arm(own, ms, action) {
    clearTimeout(own.timer);
    own.timer = setTimeout(action, ms);
}

// Ends listening but keeps the text; onend normally follows, the timer covers
// browsers where it does not
function stop(own) {
    own.rec.stop();
    arm(own, END_GRACE_MS, () => finish(own));
}

function close(own) {
    if (session !== own) return false;
    session = null;
    clearTimeout(own.timer);
    hidePanel();
    return true;
}

export function cancelVoice() {
    const own = session;
    if (own && close(own)) own.rec.abort();
}

function fail(own, key) {
    if (!close(own)) return;
    own.rec.abort();
    showToast(t(key), 'error');
}

async function finish(own) {
    if (!close(own)) return;
    if (!own.text) { showToast(t('voice_err_nothing'), 'error'); return; }
    const uid = auth.currentUser?.uid;
    if (!uid) return;

    const text = (own.text[0].toUpperCase() + own.text.slice(1)).slice(0, MAX_TEXT);
    showToast(`${t('voice_added')} ${text}`);
    try {
        const created = await addTodo(
            uid, own.page === 'todo' ? getTodayEpoch() : 0,
            own.page === 'keepInMind' ? escapeHtml(text) : text, // notes are stored as HTML
            Date.now(), own.page
        );
        recordChange({ created: [created.id] });
    } catch (e) {
        console.error('voice:', e);
        showToast(t('err_create_todo'), 'error');
    }
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// --- Panel ---

function showPanel(text) {
    document.getElementById('voice-text').textContent = text || t('voice_listening');
    document.getElementById('voice-panel').classList.remove('hidden');
    document.getElementById('voice-btn').classList.add('listening');
}

function hidePanel() {
    document.getElementById('voice-panel').classList.add('hidden');
    document.getElementById('voice-btn').classList.remove('listening');
}

let voiceInitialized = false;

// onSignIn runs again after a re-login — listeners must not stack up
export function initVoice() {
    if (voiceInitialized || !Recognition) return;
    voiceInitialized = true;
    const btn = document.getElementById('voice-btn');
    const setTitle = () => { btn.title = t('voice_title'); };
    setTitle();
    document.addEventListener('lang-changed', setTitle);
    btn.classList.remove('hidden');
    btn.addEventListener('click', () => { session ? stop(session) : start(); });
    document.getElementById('voice-done').addEventListener('click', () => { if (session) stop(session); });
    document.getElementById('voice-cancel').addEventListener('click', cancelVoice);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') cancelVoice();
    });
}
