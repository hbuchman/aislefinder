import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { flushSync } from 'react-dom';
import { fetchLists, pushList, deleteListRemote, putAisleOverride, resolveAisleOverrides, processGroceryList, claimDeviceLists } from './api';
import { getAccessToken } from './auth';
import { guestCredential, hasDeviceKey } from './deviceIdentity';
import {
  itemsHash,
  itemKey,
  resolveOrganizeFormat,
  applyAisleOverrides,
  buildOfflineOrganizedGroups,
  buildMarkdownFromGroups,
  remapCheckedItems,
  parseGroceryListToGroups,
} from './listUtils';
import { isOnline, onNetworkChange } from './network';

import { loadState, saveState } from './storage';

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// Exponential backoff for the dirty-queue flushers below, so a persistently
// failing push (server error, not just being offline — the caller already
// skips the attempt entirely while offline, so this never counts that as a
// failure) doesn't retry on every debounce tick or reconnect. Caps at 5min.
const BACKOFF_BASE_MS = 5000;
const BACKOFF_MAX_MS = 5 * 60 * 1000;
const makeBackoff = () => ({ failures: 0, nextAttemptAt: 0 });
const backoffReady = (state) => Date.now() >= state.nextAttemptAt;
const backoffRecordFailure = (state) => {
  state.failures += 1;
  state.nextAttemptAt = Date.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (state.failures - 1));
};
const backoffRecordSuccess = (state) => { state.failures = 0; state.nextAttemptAt = 0; };

// In-flight organize() fetches, keyed by `${listId}::${hash}::${storeId}::${format}`.
// Module-level (not per-hook-instance) so a background prefetch kicked off from
// list mode and a foreground organize() from Shop mode for the same list state
// share one Kroger round trip instead of firing twice — the exact moment that
// matters is tapping "Shop" while a prefetch is still in flight.
const inFlightOrganizes = new Map();

export const newList = (name = 'My Groceries') => {
  const now = new Date().toISOString();
  return {
    id: uid(),
    name,
    items: [],
    store: null,
    organized: null,        // markdown from the last organize call
    organizedBy: null,      // 'aisle' | 'category' — the format actually applied
    formatPreference: null, // 'aisle' | 'category' | null — explicit user choice; null means auto
    checkedItems: {},
    collapsedGroups: {},
    customCategoryOrder: null,
    shareCode: null,
    members: [],
    // Everything ever bought under this name: itemKey -> { name, count,
    // lastAt, lastStore }. A list is a permanent, named thing, so its
    // shopping history lives on the list itself — there are no per-trip
    // records (see migrateTripsToHistory).
    history: {},
    createdAt: now,
    updatedAt: now,
    lastShoppedAt: null,
  };
};

// Fold one purchase of `name` into a history map, in place.
const recordPurchase = (history, name, at, storeName) => {
  const key = itemKey(name);
  if (!key) return history;
  const existing = history[key];
  const isNewer = !existing || (at || '') > (existing.lastAt || '');
  history[key] = {
    name,
    count: (existing ? existing.count : 0) + 1,
    lastAt: isNewer ? at : existing.lastAt,
    lastStore: isNewer ? storeName : existing.lastStore,
  };
  return history;
};

// Union of two history maps: the most recent purchase wins for when/where,
// and counts take the higher of the two rather than summing — two devices
// that have both folded the same trip would otherwise double-count it every
// time they sync.
export const mergeHistories = (a = {}, b = {}) => {
  const out = { ...a };
  Object.entries(b).forEach(([key, entry]) => {
    const existing = out[key];
    if (!existing) { out[key] = entry; return; }
    const newer = (entry.lastAt || '') > (existing.lastAt || '') ? entry : existing;
    out[key] = {
      name: newer.name || existing.name,
      count: Math.max(existing.count || 0, entry.count || 0),
      lastAt: newer.lastAt,
      lastStore: newer.lastStore,
    };
  });
  return out;
};

// A list is on the server only once it's actually shared. Signed-in users sync
// everything; a guest gets a server-side identity the moment they create or
// join a share code (see deviceIdentity.js) and only these lists leave the
// device, so guest sharing never turns into "every install uploads its lists".
export const isSharedList = (list) =>
  !!(list && (list.shareCode || (list.members && list.members.length > 1)));

// The "Bought before" rows for a list: its history, most bought first.
export const listHistoryItems = (list) =>
  Object.values((list && list.history) || {}).sort((a, b) => (b.count || 0) - (a.count || 0));

export const newItem = (name, addedBy = null, fromList = null) => ({
  id: uid(),
  name: name.trim().toLowerCase(),
  addedAt: new Date().toISOString(),
  addedBy,
  fromList,
});

// One-time migration from the pre-redesign single-list format.
const migrateLegacyState = () => {
  const textInput = loadState('textInput', '');
  const groceryList = loadState('groceryList', '');
  if (!textInput.trim() && !groceryList) return null;

  const list = newList();
  list.items = textInput
    .split(/[\n,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((name) => newItem(name));
  list.store = loadState('selectedStore', null);
  list.organized = groceryList || null;
  list.organizedForHash = groceryList ? itemsHash(list.items) : null;
  list.organizedBy = loadState('organizeByCategory', true) ? 'category' : 'aisle';
  list.checkedItems = loadState('checkedItems', {});
  list.collapsedGroups = loadState('collapsedGroups', {});
  list.customCategoryOrder = loadState('customCategoryOrder', null);
  return list;
};

// One-time migration off the per-trip model. A name used to map to one active
// list plus a `status: 'completed'` record for every shopping trip under it,
// which is why finishing a shop could leave a name with no active list and
// tapping it in "Your Lists" reopened an old trip, items and check marks and
// all. Now a name is one permanent list that carries its own purchase history:
// every completed trip is folded into its list's `history` and dropped, and
// same-name duplicates left behind by that model are merged into one.
//
// Returns { lists, touchedIds, droppedIds } — droppedIds are records the
// server may still hold, so the caller queues deletes for them. Idempotent: a
// no-op once no record carries a `status` field.
const migrateTripsToHistory = (saved) => {
  if (!saved.some((l) => l.status !== undefined)) {
    return { lists: saved, touchedIds: [], droppedIds: [] };
  }

  const nameKey = (l) => (l.name || '').trim().toLowerCase();
  const groups = new Map(); // nameKey -> { keeper, folded: [] }
  const order = [];
  saved.forEach((l) => {
    const key = nameKey(l);
    if (!groups.has(key)) { groups.set(key, { keeper: null, folded: [] }); order.push(key); }
    const group = groups.get(key);
    if (l.status === 'completed') { group.folded.push(l); return; }
    // Of several same-name active lists, the most recently updated survives
    if (!group.keeper || (l.updatedAt || '') > (group.keeper.updatedAt || '')) {
      if (group.keeper) group.folded.push(group.keeper);
      group.keeper = l;
    } else {
      group.folded.push(l);
    }
  });

  const lists = [];
  const touchedIds = [];
  const droppedIds = [];
  order.forEach((key) => {
    const { keeper, folded } = groups.get(key);
    const newestFirst = [...folded].sort((a, b) => (
      (b.completedAt || b.updatedAt || '').localeCompare(a.completedAt || a.updatedAt || '')
    ));
    // A name whose only records are finished trips still becomes a real list —
    // that's the whole point: the name survives, the trips don't.
    const base = keeper || {
      ...newList(newestFirst[0].name),
      store: newestFirst[0].store || null,
      formatPreference: newestFirst[0].formatPreference || null,
    };

    let history = { ...(base.history || {}) };
    let items = base.items || [];
    let lastShoppedAt = base.lastShoppedAt || null;

    newestFirst.forEach((old) => {
      const at = old.completedAt || old.updatedAt || null;
      if (old.status === 'completed') {
        const storeName = old.store ? old.store.name : null;
        (old.items || []).forEach((it) => recordPurchase(history, it.name, at, storeName));
        if (!lastShoppedAt || (at || '') > lastShoppedAt) lastShoppedAt = at;
      } else {
        // A duplicate active list: its items join the survivor's
        const onList = new Set(items.map((it) => it.name));
        items = [...items, ...(old.items || []).filter((it) => !onList.has(it.name))];
      }
      history = mergeHistories(history, old.history || {});
      droppedIds.push(old.id);
    });

    const migrated = { ...base, items, history, lastShoppedAt };
    delete migrated.status;
    delete migrated.completedAt;
    lists.push(migrated);
    touchedIds.push(migrated.id);
  });

  return { lists, touchedIds, droppedIds };
};

// Add ids to one of the persisted sync queues.
const queueIds = (stateKey, ids) => {
  if (ids.length === 0) return;
  const queued = new Set(loadState(stateKey, []));
  ids.forEach((id) => queued.add(id));
  saveState(stateKey, [...queued]);
};

const initialLists = () => {
  const saved = loadState('lists', null);
  if (saved && saved.length > 0) {
    const { lists, touchedIds, droppedIds } = migrateTripsToHistory(saved);
    queueIds('dirtyListIds', touchedIds);
    if (droppedIds.length > 0) {
      // The dropped trips still exist server-side; queue the deletes so a pull
      // can't bring them back, and so other devices see them go too.
      queueIds('dirtyDeleteIds', droppedIds);
      const dirty = new Set(loadState('dirtyListIds', []));
      droppedIds.forEach((id) => dirty.delete(id));
      saveState('dirtyListIds', [...dirty]);
    }
    return lists;
  }
  const migrated = migrateLegacyState();
  return [migrated || newList()];
};

export const daysAgoLabel = (iso) => {
  if (!iso) return 'an unknown time ago';
  const days = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 86400000));
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days} days ago`;
};

// Plain-text grounding for the chat assistant: the current list plus the most
// recent purchase of each item across every list's history. Built client-side
// since list/history data lives on-device (localStorage), not queryable from
// the backend — see lists_backend.py's docstring.
export const buildChatContext = (currentList, lists = []) => {
  const parts = [];

  if (currentList && currentList.items.length > 0) {
    parts.push(`Current list ("${currentList.name}"): ${currentList.items.map((it) => it.name).join(', ')}.`);
  } else {
    parts.push('The current list is empty.');
  }

  // Most recent purchase of each item across all lists
  const lastSeen = new Map();
  lists.forEach((list) => {
    Object.values(list.history || {}).forEach((entry) => {
      const key = itemKey(entry.name);
      const existing = lastSeen.get(key);
      if (!existing || (entry.lastAt || '') > (existing.lastAt || '')) lastSeen.set(key, entry);
    });
  });

  if (lastSeen.size > 0) {
    const lines = [...lastSeen.values()]
      .sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''))
      .slice(0, 40)
      .map((entry) => `- ${entry.name} — ${daysAgoLabel(entry.lastAt)}${entry.lastStore ? ` at ${entry.lastStore}` : ''}`);
    parts.push(`Recent purchases (most recent first):\n${lines.join('\n')}`);
  }

  return parts.join('\n\n');
};

// Main store hook. `user` is the auth user (null in guest mode); when signed
// in, changes sync to the backend and remote changes are polled in.
export const useLists = (user) => {
  const [lists, setLists] = useState(initialLists);
  const [currentListId, setCurrentListId] = useState(() => loadState('currentListId', null));
  // Aisle/category corrections a shopper has set, keyed by store then by
  // lowercased item name — kept outside the per-list `organized` markdown (the
  // backend overwrites that on every re-organize) and reused across trips at
  // the same store. Placement: {kind:'aisle',value} | {kind:'category',value} |
  // {kind:'none'}. Device-local for now; a signed-in sync path can follow.
  const [aisleOverrides, setAisleOverridesState] = useState(() => loadState('aisleOverrides', {}));
  // Item -> remembered aisle/category placement, per store and format, built
  // from organize results and single-item lookups as they happen. Lets Shop
  // mode reconstruct a previously-seen item's group offline without a network
  // call. Shape: { [storeId]: { [itemKey]: { aisle: {group,updatedAt},
  // category: {group,updatedAt} } } }.
  const [itemHistory, setItemHistory] = useState(() => loadState('itemAisleHistory', {}));
  // A shopper's drag-to-reorder section arrangement, remembered per store and
  // format so it's applied automatically on the next trip there instead of
  // starting over each time a list completes and a fresh one takes its place.
  // Shape: { [storeId]: { [format]: [groupName, ...] } }. Device-local.
  const [categoryOrders, setCategoryOrders] = useState(() => loadState('categoryOrders', {}));
  // Items a shopper has dismissed from the "You often buy" suggestions —
  // still counted in history, just never surfaced again. Device-local.
  const [hiddenFrequentItems, setHiddenFrequentItems] = useState(() => loadState('hiddenFrequentItems', []));
  const dirtyIds = useRef(new Set(loadState('dirtyListIds', [])));
  // Aisle/category overrides set while offline (or whose push failed) — keys
  // are `${storeId}::${itemKey}`, flushed the same way dirty lists are.
  const dirtyOverrideKeys = useRef(new Set(loadState('dirtyOverrideKeys', [])));
  // List deletes made offline (or whose push failed) — the list itself is
  // already gone from `lists`/localStorage, so this is the only record that
  // the server still needs to hear about it.
  const dirtyDeleteIds = useRef(new Set(loadState('dirtyDeleteIds', [])));
  const pushBackoff = useRef(makeBackoff());
  const overridePushBackoff = useRef(makeBackoff());
  const deletePushBackoff = useRef(makeBackoff());
  const pushTimer = useRef(null);
  // One claim attempt per session (see the sign-in pull effect below)
  const claimedDevice = useRef(false);

  useEffect(() => { saveState('lists', lists); }, [lists]);
  useEffect(() => { saveState('currentListId', currentListId); }, [currentListId]);
  useEffect(() => { saveState('aisleOverrides', aisleOverrides); }, [aisleOverrides]);
  useEffect(() => { saveState('itemAisleHistory', itemHistory); }, [itemHistory]);
  useEffect(() => { saveState('categoryOrders', categoryOrders); }, [categoryOrders]);
  useEffect(() => { saveState('hiddenFrequentItems', hiddenFrequentItems); }, [hiddenFrequentItems]);

  const currentList = useMemo(() => {
    const found = lists.find((l) => l.id === currentListId);
    return found || lists[0] || null;
  }, [lists, currentListId]);

  // Make sure currentListId always points at a list that still exists
  useEffect(() => {
    if (currentList && currentList.id !== currentListId) setCurrentListId(currentList.id);
  }, [currentList, currentListId]);

  const markDirty = useCallback((id) => {
    dirtyIds.current.add(id);
    saveState('dirtyListIds', [...dirtyIds.current]);
  }, []);

  // ---- sync identity ----

  // What the sync calls authenticate with: a Cognito access token when signed
  // in, this device's guest key when not. Null means there's nothing to sync
  // with — a guest who has never shared has no server-side identity at all.
  const syncCredential = useCallback(async () => {
    if (user) return (await getAccessToken()) || null;
    return hasDeviceKey() ? guestCredential() : null;
  }, [user]);

  // Whether this install has any reason to talk to the backend at all.
  const sharesAnyList = useMemo(() => lists.some(isSharedList), [lists]);
  const syncActive = !!user || (sharesAnyList && hasDeviceKey());

  // ---- mutations ----

  const updateList = useCallback((id, patch) => {
    setLists((prev) => prev.map((l) => {
      if (l.id !== id) return l;
      const changes = typeof patch === 'function' ? patch(l) : patch;
      return { ...l, ...changes, updatedAt: new Date().toISOString() };
    }));
    markDirty(id);
  }, [markDirty]);

  const addItem = useCallback((listId, name) => {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed) return false;
    let added = false;
    // flushSync forces the update through synchronously so `added` reflects
    // the real outcome by the time we return it below — without it, the
    // updater runs during React's deferred render phase, after this
    // function has already returned the stale initial value.
    flushSync(() => {
      setLists((prev) => prev.map((l) => {
        if (l.id !== listId) return l;
        if (l.items.some((it) => it.name === trimmed)) return l;
        added = true;
        return {
          ...l,
          items: [newItem(trimmed, user ? user.displayName : null), ...l.items],
          updatedAt: new Date().toISOString(),
        };
      }));
    });
    markDirty(listId);
    return added;
  }, [user, markDirty]);

  const removeItem = useCallback((listId, itemId) => {
    updateList(listId, (l) => ({ items: l.items.filter((it) => it.id !== itemId) }));
  }, [updateList]);

  const editItem = useCallback((listId, itemId, name) => {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed) return false;
    let edited = false;
    flushSync(() => {
      setLists((prev) => prev.map((l) => {
        if (l.id !== listId) return l;
        if (l.items.some((it) => it.id !== itemId && it.name === trimmed)) return l;
        edited = true;
        return {
          ...l,
          items: l.items.map((it) => (it.id === itemId ? { ...it, name: trimmed } : it)),
          updatedAt: new Date().toISOString(),
        };
      }));
    });
    if (edited) markDirty(listId);
    return edited;
  }, [markDirty]);

  // Save/clear a shopper's aisle or category correction for an item at a store.
  // Writes device-local immediately (so it works offline/guest), then pushes a
  // vote to the backend when signed in — the sync layer resolves the rest.
  const markOverrideDirty = useCallback((sid, key) => {
    dirtyOverrideKeys.current.add(`${sid}::${key}`);
    saveState('dirtyOverrideKeys', [...dirtyOverrideKeys.current]);
  }, []);

  const setAisleOverride = useCallback((storeId, itemName, placement) => {
    const sid = storeId || 'default';
    const key = itemKey(itemName);
    if (!key) return;
    setAisleOverridesState((prev) => ({
      ...prev,
      [sid]: { ...(prev[sid] || {}), [key]: placement },
    }));
    markOverrideDirty(sid, key);
    if (user && isOnline()) {
      getAccessToken().then((token) => {
        if (!token) return;
        putAisleOverride(token, {
          storeId: sid,
          item: itemName,
          placement,
          storeAisle: placement && placement.storeAisle,
        }).then(() => {
          dirtyOverrideKeys.current.delete(`${sid}::${key}`);
          saveState('dirtyOverrideKeys', [...dirtyOverrideKeys.current]);
        }).catch(() => {});
      });
    }
  }, [user, markOverrideDirty]);

  const clearAisleOverride = useCallback((storeId, itemName) => {
    const sid = storeId || 'default';
    const key = itemKey(itemName);
    setAisleOverridesState((prev) => {
      if (!prev[sid] || !(key in prev[sid])) return prev;
      const forStore = { ...prev[sid] };
      delete forStore[key];
      return { ...prev, [sid]: forStore };
    });
    markOverrideDirty(sid, key);
    if (user && isOnline()) {
      getAccessToken().then((token) => {
        if (!token) return;
        putAisleOverride(token, { storeId: sid, item: itemName, placement: null }).then(() => {
          dirtyOverrideKeys.current.delete(`${sid}::${key}`);
          saveState('dirtyOverrideKeys', [...dirtyOverrideKeys.current]);
        }).catch(() => {});
      });
    }
  }, [user, markOverrideDirty]);

  // Remember where items were found so Shop mode can reconstruct a list's
  // groups offline. `entries` is [{name, group}]; called after a successful
  // organize or single-item lookup — device-local, never synced (it's just a
  // cache of network results, not a correction).
  const recordItemHistory = useCallback((storeId, format, entries) => {
    if (!entries || entries.length === 0) return;
    const sid = storeId || 'default';
    const now = new Date().toISOString();
    setItemHistory((prev) => {
      const forStore = { ...(prev[sid] || {}) };
      entries.forEach(({ name, group }) => {
        const key = itemKey(name);
        if (!key || !group) return;
        forStore[key] = { ...(forStore[key] || {}), [format]: { group, updatedAt: now } };
      });
      return { ...prev, [sid]: forStore };
    });
  }, []);

  // Turns a list's current item set into aisle/category groups: builds
  // locally from overrides when there's no store to look up, replays the
  // itemHistory cache when offline, or hits the backend and records the
  // results into itemHistory otherwise. Shared by ShopScreen's foreground
  // organize() (which layers its own loading spinner + error UI on top) and
  // CurrentListScreen's silent background prefetch — `silent: true` swallows
  // failures instead of throwing, since a failed prefetch just means Shop
  // mode falls back to organizing on entry like it does today. Dedupes
  // concurrent callers hitting the network for the same list/item-set/store/
  // format via `inFlightOrganizes`. Reads list state via `loadState` rather
  // than the closed-over `lists` so a debounced background caller never acts
  // on a stale snapshot.
  const organizeList = useCallback(async (listId, { silent = false } = {}) => {
    const current = loadState('lists', []);
    const list = current.find((l) => l.id === listId);
    if (!list) return null;
    const hash = itemsHash(list.items);
    const format = resolveOrganizeFormat(list);
    const sid = list.store ? list.store.id : 'default';
    const wasOffline = !!list.organizedOffline;

    if (format === 'aisle' && !list.store) {
      const groups = applyAisleOverrides(
        [{ name: 'Unsorted', items: list.items.map((it) => it.name) }],
        aisleOverrides[sid] || {},
      );
      updateList(listId, {
        organized: buildMarkdownFromGroups(groups),
        organizedBy: format,
        organizedForHash: hash,
        organizedOffline: false,
        checkedItems: remapCheckedItems(list.checkedItems, groups),
        collapsedGroups: {},
      });
      return groups;
    }

    const applyOffline = () => {
      const groups = buildOfflineOrganizedGroups(list.items, format, itemHistory[sid] || {});
      updateList(listId, {
        organized: buildMarkdownFromGroups(groups),
        organizedBy: format,
        organizedForHash: hash,
        organizedOffline: true,
        checkedItems: remapCheckedItems(list.checkedItems, groups),
        collapsedGroups: {},
      });
      return groups;
    };

    if (!isOnline()) {
      if (silent) return null;
      return applyOffline();
    }

    const key = `${listId}::${hash}::${sid}::${format}`;
    let inFlight = inFlightOrganizes.get(key);
    if (!inFlight) {
      inFlight = (async () => {
        const markdown = await processGroceryList({
          items: list.items.map((it) => it.name),
          format,
          store: list.store,
        });
        const groups = parseGroceryListToGroups(markdown);
        const entries = groups
          .filter((g) => g.name !== 'Not Found')
          .flatMap((g) => g.items.map((name) => ({ name, group: g.name })));
        recordItemHistory(sid, format, entries);
        updateList(listId, {
          organized: markdown,
          organizedBy: format,
          organizedForHash: hash,
          organizedOffline: false,
          checkedItems: wasOffline ? remapCheckedItems(list.checkedItems, groups) : {},
          collapsedGroups: {},
        });
        return groups;
      })();
      inFlightOrganizes.set(key, inFlight);
      inFlight.finally(() => { if (inFlightOrganizes.get(key) === inFlight) inFlightOrganizes.delete(key); });
    }
    try {
      return await inFlight;
    } catch (err) {
      if (silent) return null;
      if (!isOnline() || err.name === 'TypeError') return applyOffline();
      throw err;
    }
  }, [aisleOverrides, itemHistory, recordItemHistory, updateList]);

  // Remember a shopper's drag-to-reorder section arrangement for a store and
  // format, so it's applied by default the next time they shop there — even
  // once the list that was dragged has been completed and replaced.
  const recordCategoryOrder = useCallback((storeId, format, order) => {
    const sid = storeId || 'default';
    setCategoryOrders((prev) => ({
      ...prev,
      [sid]: { ...(prev[sid] || {}), [format]: order },
    }));
  }, []);

  // Pull the effective overrides for a trip (mine → household → community) and
  // merge them over the device-local cache. Best-effort; a no-op when signed
  // out, offline, or sync is unconfigured.
  const syncAisleOverrides = useCallback(async (storeId, itemNames, listId) => {
    if (!user || !isOnline() || !Array.isArray(itemNames) || itemNames.length === 0) return;
    const token = await getAccessToken();
    if (!token) return;
    const resolved = await resolveAisleOverrides(token, { listId, storeId, items: itemNames });
    if (!resolved) return;
    const sid = storeId || 'default';
    // Don't let a resync clobber a correction that hasn't confirmed as saved yet —
    // the server's answer may still reflect the pre-correction placement.
    const pending = dirtyOverrideKeys.current;
    const filtered = {};
    Object.entries(resolved).forEach(([key, value]) => {
      if (!pending.has(`${sid}::${key}`)) filtered[key] = value;
    });
    setAisleOverridesState((prev) => ({ ...prev, [sid]: { ...(prev[sid] || {}), ...filtered } }));
  }, [user]);

  const createList = useCallback((name) => {
    const list = newList(name);
    setLists((prev) => [list, ...prev]);
    setCurrentListId(list.id);
    markDirty(list.id);
    return list;
  }, [markDirty]);

  const deleteList = useCallback(async (id) => {
    const target = lists.find((l) => l.id === id);
    setLists((prev) => prev.filter((l) => l.id !== id));
    dirtyIds.current.delete(id);
    saveState('dirtyListIds', [...dirtyIds.current]);
    // A guest's unshared lists were never on the server, so there's nothing to
    // delete there — and queueing one would keep the queue alive forever.
    if (!user && !isSharedList(target)) return;
    dirtyDeleteIds.current.add(id);
    saveState('dirtyDeleteIds', [...dirtyDeleteIds.current]);
    if (!isOnline()) return;
    const credential = await syncCredential();
    if (!credential) return;
    deleteListRemote(credential, id).then(() => {
      dirtyDeleteIds.current.delete(id);
      saveState('dirtyDeleteIds', [...dirtyDeleteIds.current]);
    }).catch(() => {});
  }, [user, lists, syncCredential]);

  // Finish a shop: everything checked off is folded into this list's purchase
  // history and comes off the list; anything left unchecked stays on it for
  // next time. The list itself persists — there are no trip records to archive
  // and nothing to reopen, so a name can never end up represented by a frozen
  // copy of an old shop (see migrateTripsToHistory).
  const completeList = useCallback((id) => {
    const now = new Date().toISOString();
    setLists((prev) => prev.map((l) => {
      if (l.id !== id) return l;
      const checkedNames = new Set(
        Object.entries(l.checkedItems || {})
          .filter(([, checked]) => checked)
          .map(([key]) => key.slice(key.indexOf('::') + 2))
      );
      const bought = l.items.filter((it) => checkedNames.has(it.name));
      const base = {
        ...l,
        checkedItems: {},
        collapsedGroups: {},
        lastShoppedAt: now,
        updatedAt: now,
      };
      if (bought.length === 0) return base;
      const history = { ...(l.history || {}) };
      const storeName = l.store ? l.store.name : null;
      bought.forEach((it) => recordPurchase(history, it.name, now, storeName));
      return {
        ...base,
        items: l.items.filter((it) => !checkedNames.has(it.name)),
        history,
        // The item set changed, so the organized markdown no longer describes it
        organized: null,
        organizedBy: null,
        organizedForHash: null,
        organizedOffline: false,
      };
    }));
    markDirty(id);
  }, [markDirty]);

  const adoptRemoteList = useCallback((remote) => {
    setLists((prev) => {
      // Don't let a joined list silently double up a name you already have —
      // one list per name is the whole invariant "Your Lists" rests on.
      const collides = prev.some((l) => (
        l.id !== remote.id && l.name.trim().toLowerCase() === remote.name.trim().toLowerCase()
      ));
      const incoming = collides ? { ...remote, name: `${remote.name} (shared)` } : remote;
      return [incoming, ...prev.filter((l) => l.id !== incoming.id)];
    });
    setCurrentListId(remote.id);
  }, []);

  // Suggestions drawn from shopping history, excluding what's already listed
  // or what the shopper has dismissed from suggestions
  const frequentItems = useMemo(() => {
    if (!currentList) return [];
    const counts = {};
    lists.forEach((l) => Object.values(l.history || {}).forEach((entry) => {
      counts[entry.name] = (counts[entry.name] || 0) + (entry.count || 0);
    }));
    const onList = new Set(currentList.items.map((it) => it.name));
    const hidden = new Set(hiddenFrequentItems);
    return Object.entries(counts)
      .filter(([name]) => !onList.has(name) && !hidden.has(name))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name]) => name);
  }, [lists, currentList, hiddenFrequentItems]);

  // Dismiss an item from "You often buy" suggestions going forward.
  const hideFrequentItem = useCallback((name) => {
    const key = name.trim().toLowerCase();
    setHiddenFrequentItems((prev) => (prev.includes(key) ? prev : [...prev, key]));
  }, []);

  // The "Bought before" rows for the list being shown.
  const currentHistory = useMemo(() => listHistoryItems(currentList), [currentList]);

  // Forget one item from a list's purchase history, rather than the "Clear
  // history" trash icon's whole-list wipe.
  const deleteHistoryItem = useCallback((listId, itemName) => {
    const key = itemKey(itemName);
    updateList(listId, (l) => {
      if (!l.history || !(key in l.history)) return {};
      const history = { ...l.history };
      delete history[key];
      return { history };
    });
  }, [updateList]);

  const clearHistory = useCallback((listId) => {
    updateList(listId, { history: {} });
  }, [updateList]);

  // ---- server sync ----

  const pushDirty = useCallback(async () => {
    if (dirtyIds.current.size === 0 || !isOnline() || !backoffReady(pushBackoff.current)) return;
    const credential = await syncCredential();
    if (!credential) return;
    const current = loadState('lists', []);
    let failed = false;
    for (const id of [...dirtyIds.current]) {
      const list = current.find((l) => l.id === id);
      if (!list) { dirtyIds.current.delete(id); continue; }
      // A delete queued (or in flight) for this id wins: pushing it here would
      // re-create the record server-side after the DELETE lands, and the next
      // pull would bring the list back.
      if (dirtyDeleteIds.current.has(id)) { dirtyIds.current.delete(id); continue; }
      // A guest's unshared lists stay on the device
      if (!user && !isSharedList(list)) { dirtyIds.current.delete(id); continue; }
      try {
        const saved = await pushList(credential, list);
        dirtyIds.current.delete(id);
        if (saved && saved.members) {
          setLists((prev) => prev.map((l) => (
            l.id === id ? { ...l, members: saved.members, shareCode: saved.shareCode ?? l.shareCode } : l
          )));
        }
      } catch { failed = true; /* stays dirty; retried next cycle */ }
    }
    saveState('dirtyListIds', [...dirtyIds.current]);
    if (failed) backoffRecordFailure(pushBackoff.current); else backoffRecordSuccess(pushBackoff.current);
  }, [user, syncCredential]);

  // Flush aisle/category overrides set while offline (or whose push failed).
  // Mirrors pushDirty's shape: only drop a key from the queue once the push
  // actually succeeds, so it's retried on the next debounce/online cycle.
  const pushDirtyOverrides = useCallback(async () => {
    if (!user || dirtyOverrideKeys.current.size === 0 || !isOnline() || !backoffReady(overridePushBackoff.current)) return;
    const token = await getAccessToken();
    if (!token) return;
    const current = loadState('aisleOverrides', {});
    let failed = false;
    for (const entry of [...dirtyOverrideKeys.current]) {
      const sep = entry.indexOf('::');
      const sid = entry.slice(0, sep);
      const key = entry.slice(sep + 2);
      const placement = (current[sid] && current[sid][key]) || null;
      try {
        await putAisleOverride(token, {
          storeId: sid,
          item: key,
          placement,
          storeAisle: placement && placement.storeAisle,
        });
        dirtyOverrideKeys.current.delete(entry);
      } catch { failed = true; /* stays dirty; retried next cycle */ }
    }
    saveState('dirtyOverrideKeys', [...dirtyOverrideKeys.current]);
    if (failed) backoffRecordFailure(overridePushBackoff.current); else backoffRecordSuccess(overridePushBackoff.current);
  }, [user]);

  // Flush list deletes made offline (or whose push failed) — same shape as
  // pushDirty/pushDirtyOverrides.
  const pushDirtyDeletes = useCallback(async () => {
    if (dirtyDeleteIds.current.size === 0 || !isOnline() || !backoffReady(deletePushBackoff.current)) return;
    const credential = await syncCredential();
    if (!credential) return;
    let failed = false;
    for (const id of [...dirtyDeleteIds.current]) {
      try {
        await deleteListRemote(credential, id);
        dirtyDeleteIds.current.delete(id);
      } catch { failed = true; /* stays dirty; retried next cycle */ }
    }
    saveState('dirtyDeleteIds', [...dirtyDeleteIds.current]);
    if (failed) backoffRecordFailure(deletePushBackoff.current); else backoffRecordSuccess(deletePushBackoff.current);
  }, [syncCredential]);

  const pullRemote = useCallback(async () => {
    if (!isOnline()) return;
    const credential = await syncCredential();
    if (!credential) return;
    let remote;
    try {
      remote = await fetchLists(credential);
    } catch { return; }
    if (!remote) return; // sync not configured server-side
    const queuedDeletes = [];
    setLists((prev) => {
      const byId = new Map(prev.map((l) => [l.id, l]));
      remote.forEach((r) => {
        if (dirtyDeleteIds.current.has(r.id)) return; // delete not yet confirmed — don't resurrect it
        if (r.status === 'completed') {
          // A per-trip record from a device that hasn't migrated yet. It'll
          // push its list's folded history soon enough; meanwhile don't let the
          // trip reappear as a list here.
          queuedDeletes.push(r.id);
          return;
        }
        const local = byId.get(r.id);
        if (!local) {
          byId.set(r.id, r);
        } else if (!dirtyIds.current.has(r.id) && (r.updatedAt || '') > (local.updatedAt || '')) {
          // Purchase history is additive and each device folds its own shops
          // into it, so merge the two maps rather than letting the newer
          // record's copy win outright.
          byId.set(r.id, { ...r, history: mergeHistories(local.history, r.history) });
        }
      });
      return [...byId.values()];
    });
    // Anything local the server has never seen gets pushed on the next cycle
    const remoteIds = new Set(remote.map((r) => r.id));
    loadState('lists', []).forEach((l) => {
      if (remoteIds.has(l.id)) return;
      if (!user && !isSharedList(l)) return; // a guest's own lists aren't the server's business
      dirtyIds.current.add(l.id);
    });
    saveState('dirtyListIds', [...dirtyIds.current]);
    if (queuedDeletes.length > 0) {
      queuedDeletes.forEach((id) => dirtyDeleteIds.current.add(id));
      saveState('dirtyDeleteIds', [...dirtyDeleteIds.current]);
    }
  }, [user, syncCredential]);

  // Debounced push after any mutation
  useEffect(() => {
    if (!syncActive) return;
    clearTimeout(pushTimer.current);
    pushTimer.current = setTimeout(() => { pushDirty(); pushDirtyOverrides(); pushDirtyDeletes(); }, 1500);
    return () => clearTimeout(pushTimer.current);
  }, [lists, aisleOverrides, syncActive, pushDirty, pushDirtyOverrides, pushDirtyDeletes]);

  // When connectivity returns, flush edits queued while offline, then pull
  useEffect(() => {
    if (!syncActive) return;
    return onNetworkChange((connected) => {
      if (connected) Promise.all([pushDirty(), pushDirtyOverrides(), pushDirtyDeletes()]).then(pullRemote);
    });
  }, [syncActive, pushDirty, pushDirtyOverrides, pushDirtyDeletes, pullRemote]);

  // Pull on sign-in and every 15s while the tab is visible
  useEffect(() => {
    if (!syncActive) return;
    // Signing in on a device that shared lists as a guest: hand those lists to
    // the new account before the first pull, or they'd vanish from this device
    // (their membership rows are filed under the guest identity).
    if (user && hasDeviceKey() && !claimedDevice.current) {
      claimedDevice.current = true;
      getAccessToken()
        .then((token) => (token ? claimDeviceLists(token, guestCredential()) : null))
        .catch(() => {})
        .finally(() => { pullRemote(); });
    }
    pullRemote();
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') pullRemote();
    }, 15000);
    const onFocus = () => pullRemote();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [user, syncActive, pullRemote]);

  return {
    lists,
    currentList,
    setCurrentListId,
    updateList,
    addItem,
    removeItem,
    editItem,
    createList,
    deleteList,
    completeList,
    adoptRemoteList,
    frequentItems,
    hideFrequentItem,
    currentHistory,
    deleteHistoryItem,
    clearHistory,
    pullRemote,
    aisleOverrides,
    setAisleOverride,
    clearAisleOverride,
    syncAisleOverrides,
    itemHistory,
    recordItemHistory,
    organizeList,
    categoryOrders,
    recordCategoryOrder,
    syncCredential,
  };
};
