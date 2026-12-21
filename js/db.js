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

export const STORES = {
  logs: 'logs',
  transactions: 'transactions',
  lineItems: 'lineItems',
  settings: 'settings',
};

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

  // ----- logs ---------------------------------------------------------

  /** Every log, oldest first (stable picker order). */
  async allLogs() {
    const rows = await req(this._tx(STORES.logs).objectStore(STORES.logs).getAll());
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

  async _txnIdsForLog(logId) {
    const idx = this._tx(STORES.transactions)
      .objectStore(STORES.transactions)
      .index('logId');
    return await req(idx.getAllKeys(IDBKeyRange.only(logId)));
  }

  /** Raw transaction records of one log, oldest first. */
  async _rawTransactions(logId) {
    const idx = this._tx(STORES.transactions)
      .objectStore(STORES.transactions)
      .index('logId');
    const rows = await req(idx.getAll(IDBKeyRange.only(logId)));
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
    const index = this._tx(STORES.lineItems)
      .objectStore(STORES.lineItems)
      .index('transactionId');
    return Promise.all(
      txnIds.map((id) => req(index.count(IDBKeyRange.only(id))))
    );
  }

  /** The next human-visible sequence number (1, 2, 3 ...) for a log. */
  async _nextSeqNo(logId) {
    const rows = await this._rawTransactions(logId);
    return rows.reduce((m, r) => Math.max(m, Number(r.seqNo) || 0), 0) + 1;
  }

  // ----- ledger writes -------------------------------------------------

  /**
   * Log one completed sale (into `logId`) plus its line items, and return
   * the freshly created record so the caller can append it without
   * re-reading everything.
   */
  async insertTransaction(logId, total, items, saleDate, createdAt, ppnRate = 0) {
    const seqNo = await this._nextSeqNo(logId);
    const tx = this._tx([STORES.transactions, STORES.lineItems], 'readwrite');
    const id = await req(
      tx.objectStore(STORES.transactions).add({
        logId,
        seqNo,
        total: Number(total),
        createdAt,
        saleDate: String(saleDate || ''),
        ppnRate: Number(ppnRate) || 0,
      })
    );
    this._putLineItems(tx, id, items || []);
    await done(tx);
    return {
      id,
      logId,
      seqNo,
      total: Number(total),
      createdAt,
      saleDate: String(saleDate || ''),
      ppnRate: Number(ppnRate) || 0,
      itemCount: (items || []).length,
    };
  }

  /**
   * Re-insert just-deleted sales verbatim (the Undo path), all or none.
   * `sales` is a list of {record, items}.
   */
  async restoreTransactions(sales) {
    const tx = this._tx([STORES.transactions, STORES.lineItems], 'readwrite');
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
      logId: record.logId,
      seqNo: record.seqNo,
      total: Number(record.total),
      createdAt: String(record.createdAt),
      saleDate: String(record.saleDate || ''),
      ppnRate: Number(record.ppnRate) || 0,
    });
    this._putLineItems(tx, record.id, items);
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
    const idx = this._tx(STORES.lineItems)
      .objectStore(STORES.lineItems)
      .index('transactionId');
    const rows = await req(idx.getAll(IDBKeyRange.only(txnId)));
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

  /**
   * Save an edited sale: its new lines and its figures, all or none, so an
   * interrupted save can't leave a total that disagrees with its lines.
   */
  async updateSale(txnId, { total, seqNo, createdAt, saleDate }, items) {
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
      });
    }
    await done(tx);
  }

  /** Give each [txnId, seqNo] pair its new number, all or none. */
  async renumberTransactions(numbers) {
    const tx = this._tx(STORES.transactions, 'readwrite');
    const store = tx.objectStore(STORES.transactions);
    for (const [id, seqNo] of numbers) {
      const rec = await req(store.get(id));
      if (rec) store.put({ ...rec, seqNo });
    }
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
   * IndexedDB has no cascade, so the children go by hand — the same shape
   * as _delete_log_contents in the Python layer.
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

  async getSetting(key, fallback = null) {
    const rec = await req(
      this._tx(STORES.settings).objectStore(STORES.settings).get(key)
    );
    return rec ? rec.value : fallback;
  }

  async allSettings() {
    const rows = await req(
      this._tx(STORES.settings).objectStore(STORES.settings).getAll()
    );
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
    const [logs, transactions, lineItems, settings] = await Promise.all([
      req(this._tx(STORES.logs).objectStore(STORES.logs).getAll()),
      req(this._tx(STORES.transactions).objectStore(STORES.transactions).getAll()),
      req(this._tx(STORES.lineItems).objectStore(STORES.lineItems).getAll()),
      req(this._tx(STORES.settings).objectStore(STORES.settings).getAll()),
    ]);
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

    const names = [
      STORES.logs,
      STORES.transactions,
      STORES.lineItems,
      STORES.settings,
    ];
    const tx = this._tx(names, 'readwrite');
    for (const n of names) tx.objectStore(n).clear();
    for (const r of payload.logs) tx.objectStore(STORES.logs).put(r);
    for (const r of payload.transactions) {
      tx.objectStore(STORES.transactions).put(r);
    }
    for (const r of payload.lineItems) tx.objectStore(STORES.lineItems).put(r);
    for (const r of payload.settings) tx.objectStore(STORES.settings).put(r);
    await done(tx);
  }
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
 * Turn a backup payload into the four record sets, dropping anything
 * unusable: rows without a key, and rows orphaned from their parent
 * (a transaction whose log is missing, a line whose sale is missing).
 * An orphan would be invisible in every log yet still occupy storage.
 */
function parseBackup(data) {
  const logs = [];
  const seenLogs = new Set();
  for (const r of asArray(data.logs)) {
    const id = keyOf(r);
    if (id === null || seenLogs.has(id)) continue;
    seenLogs.add(id);
    logs.push({
      id,
      name: String(r.name ?? '').trim() || `Log ${id}`,
      created_at: String(r.created_at ?? ''),
    });
  }

  const transactions = [];
  const seenTxns = new Set();
  for (const r of asArray(data.transactions)) {
    const id = keyOf(r);
    if (id === null || seenTxns.has(id)) continue;
    if (!seenLogs.has(r.logId)) continue; // belongs to no restored log
    seenTxns.add(id);
    transactions.push({
      id,
      logId: r.logId,
      seqNo: Math.max(0, Math.trunc(finite(r.seqNo))),
      total: finite(r.total),
      createdAt: String(r.createdAt ?? ''),
      saleDate: String(r.saleDate ?? ''),
      ppnRate: finite(r.ppnRate),
    });
  }

  const lineItems = [];
  const seenLines = new Set();
  for (const r of asArray(data.lineItems)) {
    const id = keyOf(r);
    if (id === null || seenLines.has(id)) continue;
    if (!seenTxns.has(r.transactionId)) continue; // belongs to no sale
    seenLines.add(id);
    const line = {
      id,
      transactionId: r.transactionId,
      qty: finite(r.qty),
      price: finite(r.price),
      discount: String(r.discount ?? ''),
    };
    lineItems.push(keepQtyText(line, r.qtyText));
  }

  // Settings are keyed by name and read back through their own coercion
  // (see SettingsStore), so only the shape is enforced here.
  const settings = [];
  const seenKeys = new Set();
  for (const r of asArray(data.settings)) {
    const key = String(r && r.key ? r.key : '');
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    settings.push({ key, value: String(r.value ?? '') });
  }

  return { logs, transactions, lineItems, settings };
}
