import { db } from './firebase.js';
import {
    collection, addDoc, onSnapshot, query, orderBy,
    updateDoc, doc, deleteDoc, where, getDocs, writeBatch,
    setDoc, increment, runTransaction
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

export function getTodayEpoch() {
    const now = new Date();
    return Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000);
}

function todosRef(uid) {
    return collection(db, 'users', uid, 'todos');
}

// Moves all unchecked past todos to today and increments moveCount.
// Load, tab-visible and day rollover can all ask for this at once — they share
// one run, otherwise each reads the same stale dates and moveCount goes up twice.
let moveInFlight = null;

export function moveTodos(uid) {
    if (!moveInFlight) moveInFlight = runMoveTodos(uid).finally(() => { moveInFlight = null; });
    return moveInFlight;
}

const isPastTodo = (data, today) =>
    !data.isDone && (!data.page || data.page === 'todo') && data.dateEpochDay < today;

async function runMoveTodos(uid) {
    const today = getTodayEpoch();
    const q = query(todosRef(uid), where('isDone', '==', false));
    const snapshot = await getDocs(q);
    const refs = snapshot.docs.filter(d => isPastTodo(d.data(), today)).map(d => d.ref);
    if (refs.length === 0) return;

    try {
        // Re-read each todo inside a transaction: another device may have moved it
        // already, or it was just dragged to another day — then it stays untouched
        await runTransaction(db, async tx => {
            const fresh = await Promise.all(refs.map(ref => tx.get(ref)));
            fresh.forEach(snap => {
                if (!snap.exists() || !isPastTodo(snap.data(), today)) return;
                tx.update(snap.ref, { dateEpochDay: today, moveCount: (snap.data().moveCount || 0) + 1 });
            });
        });
    } catch (e) {
        if (e?.code !== 'unavailable') throw e;
        // Transactions need the server; offline the batch still moves the todos
        // through the local cache (increment() so a concurrent write isn't lost)
        const batch = writeBatch(db);
        refs.forEach(ref => batch.update(ref, { dateEpochDay: today, moveCount: increment(1) }));
        await batch.commit();
    }
}

export function subscribeTodos(uid, callback) {
    const q = query(todosRef(uid), orderBy('sortOrder', 'asc'));
    return onSnapshot(q, snapshot => {
        const todos = [];
        snapshot.forEach(d => todos.push({ id: d.id, ...d.data() }));
        callback(todos);
    });
}

export async function addTodo(uid, dateEpoch, text = '', sortOrder = Date.now(), page = 'todo', parentId = null, { isToggle = false, collapsed = false } = {}) {
    return addDoc(todosRef(uid), {
        text,
        isDone: false,
        dateEpochDay: dateEpoch,
        sortOrder,
        moveCount: 0,
        page,
        parentId,
        isToggle,
        collapsed,
        createdAt: Date.now(),
    });
}

// Re-creates a deleted todo for undo. The original document is gone, so this
// hands back a new id — callers remap anything that pointed at the old one.
export async function restoreTodo(uid, data) {
    return addDoc(todosRef(uid), {
        text: data.text ?? '',
        isDone: !!data.isDone,
        dateEpochDay: data.dateEpochDay ?? 0,
        sortOrder: data.sortOrder ?? Date.now(),
        moveCount: data.moveCount ?? 0,
        page: data.page ?? 'todo',
        parentId: data.parentId ?? null,
        isToggle: !!data.isToggle,
        collapsed: !!data.collapsed,
        createdAt: data.createdAt ?? Date.now(),
        completedAt: data.completedAt ?? null,
        ...(data.recurrenceId ? { recurrenceId: data.recurrenceId } : {}),
    });
}

export async function toggleTodo(uid, id, newState) {
    return updateDoc(doc(db, 'users', uid, 'todos', id), {
        isDone: newState,
        completedAt: newState ? Date.now() : null,
    });
}

export async function cleanupNotes(uid) {
    const oneDayAgo = Date.now() - 86400000;
    const batch = writeBatch(db);

    for (const page of ['keepInMind', 'soon']) {
        const q = query(todosRef(uid), where('page', '==', page), where('isDone', '==', true));
        const snapshot = await getDocs(q);
        snapshot.docs.forEach(d => {
            const { completedAt } = d.data();
            if (completedAt && completedAt < oneDayAgo) {
                batch.delete(d.ref);
            }
        });
    }

    await batch.commit();
}

export async function updateTodoText(uid, id, text) {
    return updateDoc(doc(db, 'users', uid, 'todos', id), { text });
}

export async function updateSortOrder(uid, id, sortOrder) {
    return updateDoc(doc(db, 'users', uid, 'todos', id), { sortOrder });
}

export async function moveTodoToDay(uid, id, dateEpochDay, sortOrder) {
    return updateDoc(doc(db, 'users', uid, 'todos', id), { dateEpochDay, sortOrder });
}

export async function deleteTodo(uid, id) {
    return deleteDoc(doc(db, 'users', uid, 'todos', id));
}

export async function setIsToggle(uid, id, isToggle) {
    return updateDoc(doc(db, 'users', uid, 'todos', id), { isToggle });
}

export async function setCollapsed(uid, id, collapsed) {
    return updateDoc(doc(db, 'users', uid, 'todos', id), { collapsed });
}

export async function setParent(uid, id, parentId) {
    return updateDoc(doc(db, 'users', uid, 'todos', id), { parentId });
}

function localDayKey(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

export const isCalendarTodo = todo => !todo.page || todo.page === 'todo';

// Keeps the daily productivity summary in step with one checkbox change. Every
// completion that is taken back comes off the day it was counted on, so a todo is
// never in the statistics twice however often it is checked and unchecked.
// `todo` is its state before the change. Open todos that were carried over are not
// stored here — charts.js adds them live (see openCarriedOver).
// Uses Firestore increment so concurrent writes from multiple devices don't conflict.
export async function recordProductivity(uid, todo, isDone) {
    if (!isCalendarTodo(todo)) return;
    const bucket = String(Math.min(todo.moveCount || 0, 5));
    const day = localDayKey(!isDone && todo.completedAt ? new Date(todo.completedAt) : undefined);
    const ref = doc(db, 'users', uid, 'productivity', day);
    await setDoc(ref, { [bucket]: increment(isDone ? 1 : -1) }, { merge: true });
}
