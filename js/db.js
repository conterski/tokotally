/**
 * IndexedDB data layer — the web counterpart of backend/database.py.
 *
 * This is the only module that touches storage; the stores call into it
 * through the same small, intention-revealing API the Python version
 * exposes, so the view-model logic above it reads identically.
 *
 * Object stores mirror the SQLite tables one-for-one (logs, transactions,
 * lineItems, settings). Where SQLite did the work in a query — item
 * counts, the next seq_no, cascade deletes — we do it over an index
 * instead; a shop's ledger is small enough that reading a log's rows is
 * cheap, and the stores add up its totals from those.
 */

import { keepQtyText } from './core.js';

const DB_NAME = 'tokotally';
const DB_VERSION = 1;

const STORES = {
  logs: 'logs',
  transactions: 'transactions',
  lineItems: 'lineItems',
  settings: 'settings',
};
const ALL_STORES = Object.values(STORES);

/** Promise wrapper for an IDBRequest. */
function req(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Promise that settles when a transaction commits (or fails). */
function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

export class Database {
  constructor(db) {
    this._db = db;
  }

  /**
   * Open (creating on first run) the database and guarantee the
   * invariant the app relies on everywhere: at least one log exists.
   */
  static async open(name = DB_NAME) {
    const open = indexedDB.open(name, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(STORES.logs)) {
        db.createObjectStore(STORES.logs, {
          keyPath: 'id',
          autoIncrement: true,
        });
      }
      if (!db.objectStoreNames.contains(STORES.transactions)) {
        const t = db.createObjectStore(STORES.transactions, {
          keyPath: 'id',
          autoIncrement: true,
        });
        // Every ledger read is "the rows of one log", so index it.
        t.createIndex('logId', 'logId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.lineItems)) {
        const li = db.createObjectStore(STORES.lineItems, {
          keyPath: 'id',
          autoIncrement: true,
        });
        // Lookup-by-parent drives both the item count and the hand-rolled
        // cascade delete.
        li.createIndex('transactionId', 'transactionId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.settings)) {
        db.createObjectStore(STORES.settings, { keyPath: 'key' });
      }
    };
    const raw = await req(open);
    const db = new Database(raw);
    await db._ensureDefaultLog();
    return db;
  }

  async _ensureDefaultLog() {
    const logs = await this.allLogs();
    if (logs.length === 0) await this.createLog('Log 1');
  }

  _tx(names, mode = 'readonly') {
    return this._db.transaction(names, mode);
  }

  /** An object store opened for reading, in a transaction of its own. */
  _read(name) {
    return this._tx(name).objectStore(name);
  }

  // ----- logs ---------------------------------------------------------

  /** Every log, oldest first (stable picker order). */
  async allLogs() {
    const rows = await req(this._read(STORES.logs).getAll());
    return rows
      .sort((a, b) => a.id - b.id)
      .map((r) => ({ id: r.id, name: String(r.name) }));
  }

  async createLog(name) {
    const tx = this._tx(STORES.logs, 'readwrite');
    const id = await req(
      tx.objectStore(STORES.logs).add({ name: String(name) })
    );
    await done(tx);
    return { id, name: String(name) };
  }

  async renameLog(logId, name) {
    const tx = this._tx(STORES.logs, 'readwrite');
    const store = tx.objectStore(STORES.logs);
    const rec = await req(store.get(logId));
    if (rec) {
      rec.name = String(name);
      store.put(rec);
    }
    await done(tx);
  }

  /** Delete a log and everything inside it (transactions + their lines). */
  async deleteLog(logId) {
    const ids = await this._txnIdsForLog(logId);
    const tx = this._tx(
      [STORES.logs, STORES.transactions, STORES.lineItems],
      'readwrite'
    );
    this._deleteTxnsIn(tx, ids);
    tx.objectStore(STORES.logs).delete(logId);
    await done(tx);
  }

  /**
   * Put back a log that deleteLog removed, with its sales (Undo), all or
   * none. The original keys are reused, which the key generator never
   * hands out again.
   */
  async restoreLog({ id, name }, sales) {
    const tx = this._tx(
      [STORES.logs, STORES.transactions, STORES.lineItems],
      'readwrite'
    );
    tx.objectStore(STORES.logs).add({ id, name: String(name) });
    for (const sale of sales) this._addSale(tx, sale);
    await done(tx);
  }

  // ----- ledger reads --------------------------------------------------

  _txnIdsForLog(logId) {
    const index = this._read(STORES.transactions).index('logId');
    return req(index.getAllKeys(IDBKeyRange.only(logId)));
  }

  /** Raw transaction records of one log, oldest first. */
  async _rawTransactions(logId) {
    const index = this._read(STORES.transactions).index('logId');
    const rows = await req(index.getAll(IDBKeyRange.only(logId)));
    return rows.sort((a, b) => a.seqNo - b.seqNo || a.id - b.id);
  }

  /**
   * One log's transactions in No. order, each carrying its line-item
   * count — the shape the ledger list binds to.
   */
  async allTransactions(logId) {
    const rows = await this._rawTransactions(logId);
    const counts = await this._lineItemCounts(rows.map((r) => r.id));
    return rows.map((r, i) => ({
      id: r.id,
      logId: r.logId,
      seqNo: r.seqNo,
      total: Number(r.total),
      createdAt: String(r.createdAt),
      saleDate: String(r.saleDate || ''),
      // Sales written before PPN existed have no rate: they were untaxed.
      ppnRate: Number(r.ppnRate) || 0,
      itemCount: counts[i],
    }));
  }

  /**
   * How many lines each of these sales has. Counted on the index, so no
   * line is read, and none of another log's: the cost doesn't grow with
   * the history. All the requests share one transaction.
   */
  _lineItemCounts(txnIds) {
    const index = this._read(STORES.lineItems).index('transactionId');
    return Promise.all(
      txnIds.map((id) => req(index.count(IDBKeyRange.only(id))))
    );
  }

  /** The next human-visible sequence number (1, 2, 3 ...) for a log. */
  async _nextSeqNo(logId) {
    const rows = await this._rawTransactions(logId);
    return (Number(rows.at(-1)?.seqNo) || 0) + 1;
  }

  // ----- ledger writes -------------------------------------------------

  /**
   * Log one completed sale (into `logId`) plus its line items, and return
   * the freshly created record so the caller can append it without
   * re-reading everything.
   */
  async insertTransaction(logId, total, items, saleDate, createdAt, ppnRate = 0) {
    const seqNo = await this._nextSeqNo(logId);
    const row = saleRow({ logId, seqNo, total, createdAt, saleDate, ppnRate });
    const tx = this._tx([STORES.transactions, STORES.lineItems], 'readwrite');
    const id = await req(tx.objectStore(STORES.transactions).add(row));
    this._putLineItems(tx, id, items);
    await done(tx);
    return { id, ...row, itemCount: items.length };
  }

  /**
   * Re-insert just-deleted sales verbatim (the Undo path), all or none.
   * `sales` is a list of {record, items}. `renumber` gives [id, seqNo]
   * pairs for sales that must first move off their numbers.
   */
  async restoreTransactions(sales, renumber = []) {
    const tx = this._tx([STORES.transactions, STORES.lineItems], 'readwrite');
    await this._renumber(tx, renumber);
    for (const sale of sales) this._addSale(tx, sale);
    await done(tx);
  }

  /**
   * Add one removed sale back inside an open transaction. Reuses the
   * original key, which is safe because IndexedDB's key generator only
   * ever moves forward — no newer row can have claimed it.
   */
  _addSale(tx, { record, items }) {
    tx.objectStore(STORES.transactions).add({
      id: record.id,
      ...saleRow(record),
    });
    this._putLineItems(tx, record.id, items);
  }

  /** Give each [txnId, seqNo] pair its number, inside an open transaction. */
  async _renumber(tx, numbers) {
    const store = tx.objectStore(STORES.transactions);
    for (const [id, seqNo] of numbers) {
      const rec = await req(store.get(id));
      if (rec) store.put({ ...rec, seqNo });
    }
  }

  _putLineItems(tx, txnId, items) {
    const store = tx.objectStore(STORES.lineItems);
    for (const i of items) {
      const line = {
        transactionId: txnId,
        qty: Number(i.qty),
        price: Number(i.price),
        discount: String(i.discount || ''),
      };
      store.add(keepQtyText(line, i.qtyText));
    }
  }

  /** The raw {qty, price, discount} lines of a transaction, in order. */
  async getLineItems(txnId) {
    const index = this._read(STORES.lineItems).index('transactionId');
    const rows = await req(index.getAll(IDBKeyRange.only(txnId)));
    return rows
      .sort((a, b) => a.id - b.id)
      .map((r) =>
        keepQtyText(
          {
            qty: Number(r.qty),
            price: Number(r.price),
            discount: String(r.discount || ''),
          },
          r.qtyText
        )
      );
  }

  /** Each record with its line items: what Undo needs to put it back. */
  withLines(records) {
    return Promise.all(
      records.map(async (record) => ({
        record,
        items: await this.getLineItems(record.id),
      }))
    );
  }

  /**
   * Save an edited sale: its new lines and its figures, all or none, so an
   * interrupted save can't leave a total that disagrees with its lines.
   */
  async updateSale(txnId, { total, seqNo, createdAt, saleDate, ppnRate }, items) {
    const tx = this._tx([STORES.transactions, STORES.lineItems], 'readwrite');
    const sales = tx.objectStore(STORES.transactions);
    const lines = tx.objectStore(STORES.lineItems);
    const rec = await req(sales.get(txnId));
    if (rec) {
      // The old keys are read first: a cursor would go on to meet, and
      // delete, the new lines.
      const old = await req(
        lines.index('transactionId').getAllKeys(IDBKeyRange.only(txnId))
      );
      for (const key of old) lines.delete(key);
      this._putLineItems(tx, txnId, items);
      sales.put({
        ...rec,
        total: Number(total),
        seqNo: Number(seqNo),
        createdAt: String(createdAt),
        saleDate: String(saleDate),
        ppnRate: Number(ppnRate),
      });
    }
    await done(tx);
  }

  /** Give each [txnId, seqNo] pair its new number, all or none. */
  async renumberTransactions(numbers) {
    const tx = this._tx(STORES.transactions, 'readwrite');
    await this._renumber(tx, numbers);
    await done(tx);
  }

  /**
   * Remove a single transaction and its lines.
   *
   * Other rows keep their seqNo — the visible numbers are historical, so
   * gaps after a delete are expected and intentional.
   */
  async deleteTransaction(txnId) {
    const tx = this._tx([STORES.transactions, STORES.lineItems], 'readwrite');
    this._deleteTxnsIn(tx, [txnId]);
    await done(tx);
  }

  /**
   * Empty one log and reset its sequence counter.
   *
   * Deleting the log's rows takes its max seqNo back to 0, so the next
   * sale in this log starts again at 1. Other logs are untouched.
   */
  async clearTransactions(logId) {
    const ids = await this._txnIdsForLog(logId);
    const tx = this._tx([STORES.transactions, STORES.lineItems], 'readwrite');
    this._deleteTxnsIn(tx, ids);
    await done(tx);
  }

  /**
   * Delete transactions + their line items inside an open transaction.
   * IndexedDB has no cascade, so the children go by hand.
   */
  _deleteTxnsIn(tx, txnIds) {
    const txns = tx.objectStore(STORES.transactions);
    const lines = tx.objectStore(STORES.lineItems).index('transactionId');
    for (const id of txnIds) {
      txns.delete(id);
      const cur = lines.openKeyCursor(IDBKeyRange.only(id));
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        tx.objectStore(STORES.lineItems).delete(c.primaryKey);
        c.continue();
      };
    }
  }

  // ----- settings key/value -------------------------------------------

  async getSetting(key) {
    const rec = await req(this._read(STORES.settings).get(key));
    return rec ? rec.value : null;
  }

  async allSettings() {
    const rows = await req(this._read(STORES.settings).getAll());
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  async setSetting(key, value) {
    const tx = this._tx(STORES.settings, 'readwrite');
    tx.objectStore(STORES.settings).put({ key, value: String(value) });
    await done(tx);
  }

  // ----- backup / restore ---------------------------------------------

  /**
   * The whole database as a plain object.
   *
   * Browser storage is per-device, so this is how a ledger moves between
   * the phone and the PC (Settings -> Export).
   */
  async exportAll() {
    // One transaction, so the four record sets agree with each other.
    const tx = this._tx(ALL_STORES);
    const [logs, transactions, lineItems, settings] = await Promise.all(
      ALL_STORES.map((name) => req(tx.objectStore(name).getAll()))
    );
    return {
      format: 'tokotally-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      logs,
      transactions,
      lineItems,
      settings,
    };
  }

  /**
   * Replace everything with a previously exported payload.
   *
   * Destructive by design (it is a restore, not a merge), so the caller
   * confirms first. Keys are preserved so the transaction/line-item
   * relationships survive the round trip.
   *
   * The payload is a file from outside the app — possibly hand-edited,
   * truncated by a failed download, or written by a different version —
   * so it is parsed into the shapes the stores expect *before* anything
   * is written, and the whole import is refused if nothing usable comes
   * out. Both matter: the write clears every store first, so a payload
   * that turns out to be unusable halfway through would otherwise have
   * already destroyed the ledger it was meant to replace.
   */
  async importAll(data) {
    if (!data || data.format !== 'tokotally-backup') {
      throw new Error('Not a TokoTally backup file');
    }
    const payload = parseBackup(data);
    if (payload.logs.length === 0) {
      throw new Error('That backup has no logs in it — nothing was changed');
    }

    const tx = this._tx(ALL_STORES, 'readwrite');
    for (const name of ALL_STORES) {
      const store = tx.objectStore(name);
      store.clear();
      for (const record of payload[name]) store.put(record);
    }
    await done(tx);
  }
}

/** A sale's stored fields, each held to its type. */
function saleRow(record) {
  return {
    logId: record.logId,
    seqNo: record.seqNo,
    total: Number(record.total),
    createdAt: String(record.createdAt),
    saleDate: String(record.saleDate || ''),
    // Sales written before PPN existed have no rate: they were untaxed.
    ppnRate: Number(record.ppnRate) || 0,
  };
}

// ----- backup parsing ---------------------------------------------------
// Every field below is coerced rather than trusted. A record that cannot
// be given a usable key is dropped instead of thrown on, because one bad
// row in a long ledger should not cost the user the whole restore.

const asArray = (v) => (Array.isArray(v) ? v : []);

/** A positive integer key, or null when the record cannot be stored. */
function keyOf(record) {
  const id = record && record.id;
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** A finite number, so no NaN total can reach the ledger's arithmetic. */
function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * The records that have a key and that `belongs` accepts, by key. The first
 * one wins when a key repeats.
 */
function byKey(records, keyFor, belongs = () => true) {
  const found = new Map();
  for (const record of asArray(records)) {
    const key = keyFor(record);
    if (key !== null && !found.has(key) && belongs(record)) {
      found.set(key, record);
    }
  }
  return found;
}

/**
 * Turn a backup payload into the four record sets, dropping anything
 * unusable: rows without a key, and rows orphaned from their parent
 * (a transaction whose log is missing, a line whose sale is missing).
 * An orphan would be invisible in every log yet still occupy storage.
 */
function parseBackup(data) {
  const logs = byKey(data.logs, keyOf);
  const sales = byKey(data.transactions, keyOf, (r) => logs.has(r.logId));
  const lines = byKey(data.lineItems, keyOf, (r) => sales.has(r.transactionId));
  // Settings are keyed by name and read back through their own coercion
  // (see SettingsStore), so only the shape is enforced here.
  const settings = byKey(data.settings, (r) => String(r?.key || '') || null);

  return {
    logs: [...logs].map(([id, r]) => ({
      id,
      name: String(r.name ?? '').trim() || `Log ${id}`,
    })),
    transactions: [...sales].map(([id, r]) => ({
      id,
      ...saleRow({
        logId: r.logId,
        seqNo: Math.max(0, Math.trunc(finite(r.seqNo))),
        total: finite(r.total),
        createdAt: r.createdAt ?? '',
        saleDate: r.saleDate,
        ppnRate: finite(r.ppnRate),
      }),
    })),
    lineItems: [...lines].map(([id, r]) =>
      keepQtyText(
        {
          id,
          transactionId: r.transactionId,
          qty: finite(r.qty),
          price: finite(r.price),
          discount: String(r.discount ?? ''),
        },
        r.qtyText
      )
    ),
    settings: [...settings].map(([key, r]) => ({
      key,
      value: String(r.value ?? ''),
    })),
  };
}
