import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useLists, newItem, listHistoryItems } from './listsStore';
import { saveState } from './storage';

jest.mock('./auth', () => ({ getAccessToken: jest.fn() }));
jest.mock('./api', () => ({
  putAisleOverride: jest.fn(),
  resolveAisleOverrides: jest.fn(),
  fetchLists: jest.fn(),
  deleteListRemote: jest.fn(),
  pushList: jest.fn(),
}));

const { getAccessToken } = require('./auth');
const { putAisleOverride, resolveAisleOverrides, fetchLists, deleteListRemote, pushList } = require('./api');

// Minimal valid list record for tests that seed storage/remote state directly
// rather than going through createList.
const rawList = (overrides) => ({
  id: 'list-id',
  name: 'Groceries',
  items: [],
  store: null,
  organized: null,
  organizedBy: null,
  formatPreference: null,
  checkedItems: {},
  collapsedGroups: {},
  customCategoryOrder: null,
  shareCode: null,
  members: [],
  history: {},
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
  lastShoppedAt: null,
  ...overrides,
});

// A record in the old per-trip shape, for the migration tests
const legacyList = (overrides) => ({ ...rawList({}), status: 'active', completedAt: null, ...overrides });

// Minimal harness: renders the hook and exposes its return value on a ref so
// tests can call mutations and read back state without a UI.
const Harness = ({ storeRef, user = null }) => {
  storeRef.current = useLists(user);
  return null;
};

const setup = (user = null) => {
  const storeRef = { current: null };
  const div = document.createElement('div');
  document.body.appendChild(div);
  const root = createRoot(div);
  act(() => { root.render(<Harness storeRef={storeRef} user={user} />); });
  const rerender = () => act(() => { root.render(<Harness storeRef={storeRef} user={user} />); });
  return { storeRef, rerender };
};

beforeEach(() => {
  localStorage.clear();
  getAccessToken.mockReset().mockResolvedValue('test-token');
  putAisleOverride.mockReset();
  resolveAisleOverrides.mockReset();
  fetchLists.mockReset().mockResolvedValue([]);
  deleteListRemote.mockReset().mockResolvedValue({});
  pushList.mockReset().mockResolvedValue({});
});

it('finishing a shop folds what was bought into history and keeps the rest on the same list', () => {
  const { storeRef, rerender } = setup();

  let listId;
  act(() => {
    const list = storeRef.current.createList('Groceries');
    listId = list.id;
    storeRef.current.addItem(listId, 'milk');
    storeRef.current.addItem(listId, 'eggs');
    storeRef.current.addItem(listId, 'bread');
  });
  rerender();

  // Check off only one item, mirroring ShopScreen's checkedItems shape
  act(() => {
    storeRef.current.updateList(listId, () => ({ checkedItems: { 'Dairy::milk': true } }));
  });
  rerender();

  act(() => { storeRef.current.completeList(listId); });
  rerender();

  const { lists, currentList } = storeRef.current;

  // The list itself survives the shop — no archived copy, nothing to reopen
  expect(lists.filter((l) => l.name === 'Groceries')).toHaveLength(1);
  expect(currentList.id).toBe(listId);
  expect(currentList.items.map((it) => it.name).sort()).toEqual(['bread', 'eggs']);
  expect(currentList.checkedItems).toEqual({});
  expect(listHistoryItems(currentList).map((h) => [h.name, h.count])).toEqual([['milk', 1]]);
});

it('shopping the same list twice counts each purchase in its history', () => {
  const { storeRef, rerender } = setup();

  let listId;
  act(() => {
    const list = storeRef.current.createList('Groceries');
    listId = list.id;
    storeRef.current.addItem(listId, 'milk');
  });
  rerender();

  for (const _ of [1, 2]) {
    act(() => {
      storeRef.current.addItem(listId, 'milk');
      storeRef.current.updateList(listId, () => ({ checkedItems: { 'Dairy::milk': true } }));
    });
    rerender();
    act(() => { storeRef.current.completeList(listId); });
    rerender();
  }

  const { lists, currentList } = storeRef.current;
  expect(lists.filter((l) => l.name === 'Groceries')).toHaveLength(1);
  expect(currentList.items).toHaveLength(0);
  expect(listHistoryItems(currentList)[0]).toMatchObject({ name: 'milk', count: 2 });
});

it('finishing a shop with nothing checked off leaves the list alone', () => {
  const { storeRef, rerender } = setup();

  let listId;
  act(() => {
    const list = storeRef.current.createList('Groceries');
    listId = list.id;
    storeRef.current.addItem(listId, 'milk');
  });
  rerender();

  act(() => { storeRef.current.completeList(listId); });
  rerender();

  expect(storeRef.current.currentList.items.map((it) => it.name)).toEqual(['milk']);
  expect(listHistoryItems(storeRef.current.currentList)).toEqual([]);
});

it('newItem still normalizes names the same way used to key checkedItems', () => {
  expect(newItem('  Milk ').name).toBe('milk');
});

it('a resync does not clobber an aisle correction still awaiting server confirmation', async () => {
  putAisleOverride.mockReturnValue(new Promise(() => {})); // never resolves — still "dirty"
  resolveAisleOverrides.mockResolvedValue({ milk: { kind: 'aisle', value: 3, source: 'community' } });

  const { storeRef, rerender } = setup({ sub: 'user-1' });

  await act(async () => {
    storeRef.current.setAisleOverride('store-1', 'milk', { kind: 'category', value: 'Dairy' });
  });
  rerender();

  await act(async () => {
    await storeRef.current.syncAisleOverrides('store-1', ['milk'], 'list-1');
  });
  rerender();

  expect(storeRef.current.aisleOverrides['store-1'].milk).toEqual({ kind: 'category', value: 'Dairy' });
});

it('a resync adopts the resolved placement once the local correction has confirmed as saved', async () => {
  putAisleOverride.mockResolvedValue({ ok: true });
  resolveAisleOverrides.mockResolvedValue({ milk: { kind: 'aisle', value: 3, source: 'community' } });

  const { storeRef, rerender } = setup({ sub: 'user-1' });

  await act(async () => {
    storeRef.current.setAisleOverride('store-1', 'milk', { kind: 'category', value: 'Dairy' });
  });
  // Let the (resolved) putAisleOverride promise's .then() clear the dirty key
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  rerender();

  await act(async () => {
    await storeRef.current.syncAisleOverrides('store-1', ['milk'], 'list-1');
  });
  rerender();

  expect(storeRef.current.aisleOverrides['store-1'].milk).toEqual({ kind: 'aisle', value: 3, source: 'community' });
});

it('migrates old completed trips into their list\u2019s purchase history', () => {
  const active = legacyList({
    id: 'list-a',
    items: [newItem('bread')],
    updatedAt: '2024-03-01T00:00:00.000Z',
  });
  const trip = legacyList({
    id: 'trip-1',
    status: 'completed',
    items: [newItem('milk'), newItem('eggs')],
    store: { id: 'store-1', name: "Woodman's" },
    completedAt: '2024-02-01T00:00:00.000Z',
  });
  const olderTrip = legacyList({
    id: 'trip-2',
    status: 'completed',
    items: [newItem('milk')],
    completedAt: '2024-01-01T00:00:00.000Z',
  });
  saveState('lists', [active, trip, olderTrip]);

  const { storeRef } = setup();
  const { lists, currentList } = storeRef.current;

  // One list per name, and the trips are gone as records
  expect(lists).toHaveLength(1);
  expect(lists[0].id).toBe('list-a');
  expect(currentList.items.map((it) => it.name)).toEqual(['bread']);

  const history = listHistoryItems(currentList);
  expect(history.map((h) => [h.name, h.count])).toEqual([['milk', 2], ['eggs', 1]]);
  expect(history[0].lastStore).toBe("Woodman's");

  // The server still holds those trip records, so their deletes are queued
  expect(JSON.parse(localStorage.getItem('af_dirtyDeleteIds')).sort())
    .toEqual(['trip-1', 'trip-2']);
});

it('migrates a name whose only records are finished trips back into a real list', () => {
  saveState('lists', [
    legacyList({ id: 'other', name: 'Costco', updatedAt: '2024-03-01T00:00:00.000Z' }),
    legacyList({
      id: 'trip-1',
      name: "Woodman's",
      status: 'completed',
      items: [newItem('milk')],
      completedAt: '2024-02-01T00:00:00.000Z',
    }),
  ]);

  const { storeRef } = setup();
  const names = storeRef.current.lists.map((l) => l.name).sort();
  expect(names).toEqual(['Costco', "Woodman's"]);

  const woodmans = storeRef.current.lists.find((l) => l.name === "Woodman's");
  expect(woodmans.items).toEqual([]);
  expect(listHistoryItems(woodmans).map((h) => h.name)).toEqual(['milk']);
});

it('migration merges two active lists that share a name into one', () => {
  saveState('lists', [
    legacyList({ id: 'list-a', items: [newItem('milk')], updatedAt: '2024-01-01T00:00:00.000Z' }),
    legacyList({ id: 'list-b', items: [newItem('eggs')], updatedAt: '2024-02-01T00:00:00.000Z' }),
  ]);

  const { storeRef } = setup();

  expect(storeRef.current.lists).toHaveLength(1);
  expect(storeRef.current.lists[0].id).toBe('list-b');
  expect(storeRef.current.lists[0].items.map((it) => it.name).sort()).toEqual(['eggs', 'milk']);
});

it('a guest does not push lists they have never shared', async () => {
  const { storeRef, rerender } = setup(); // no user

  act(() => {
    const list = storeRef.current.createList('Groceries');
    storeRef.current.addItem(list.id, 'milk');
  });
  rerender();

  await act(async () => { await storeRef.current.pullRemote(); });
  expect(fetchLists).not.toHaveBeenCalled();
  expect(pushList).not.toHaveBeenCalled();
});

it('a guest syncs a shared list, identified by this device rather than an account', async () => {
  saveState('deviceKey', 'a'.repeat(32));
  saveState('guestName', 'Sam');
  saveState('lists', [rawList({ id: 'shared-1', shareCode: 'ABC123' })]);

  const { storeRef } = setup(); // no user

  await act(async () => { await storeRef.current.pullRemote(); });

  expect(getAccessToken).not.toHaveBeenCalled();
  expect(fetchLists).toHaveBeenCalledWith({ deviceKey: 'a'.repeat(32), deviceName: 'Sam' });
});

it('pullRemote does not resurrect a list whose delete is still unconfirmed', async () => {
  fetchLists.mockResolvedValue([rawList({ id: 'list-x' })]);
  deleteListRemote.mockReturnValue(new Promise(() => {})); // never confirms — stays dirty

  const { storeRef, rerender } = setup({ sub: 'user-1' });

  await act(async () => {
    await storeRef.current.deleteList('list-x');
  });
  rerender();

  await act(async () => {
    await storeRef.current.pullRemote();
  });
  rerender();

  expect(storeRef.current.lists.some((l) => l.id === 'list-x')).toBe(false);
});
