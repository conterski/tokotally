# TokoTally — web

A browser build of the TokoTally desktop app. Same sale entry, same
ledger, same money rules — laid out for a PC and for an iPhone.

No build step, no framework, no dependencies. Plain ES modules, plain
CSS, and IndexedDB for storage.

## Running it

Browsers block IndexedDB and ES modules on `file://` pages, so it has to
come off an http server even locally:

```bash
python serve.py
```

That prints two addresses — one for this PC, one for your phone on the
same Wi-Fi. Open either.

To use it on an iPhone: open the phone address in Safari, then
**Share → Add to Home Screen**. It launches full-screen with no browser
chrome.

> Offline caching (the service worker) only activates in a secure
> context — `localhost` or an https host. Over a plain-http LAN address
> the app works fine, it just isn't cached for offline use. To get
> offline on the phone, host the folder anywhere with https.

The service worker serves **network-first**, falling back to its cache
after a 3s timeout. So an update lands on the first reload, and offline
still works. It used to be stale-while-revalidate, which was quicker to
launch but always served the *previous* build first — and since files
revalidate independently, one reload could pair new markup with old CSS.
Being reliably current beats a few milliseconds on a load that is
already local.

## Layout

One DOM, two layouts, switching at 900px.

**PC** — the desktop app's two-pane split: the sale on the left (60%),
the ledger on the right (40%), line items as a real table. The whole UI
is scaled off the window against a 1100x720 reference, the same
proportional sizing `Theme.uiScale` does in the Qt app.

**iPhone** — the panes stack into one column with a bottom tab bar. Each
line item stays on a single line, scaled down to fit a 320px screen with
the discount column on: the ×1000 hint is dropped (the Line Total beside
it already shows the money), and the Line Total column has a `ch`-based
floor so figures line up across rows without ever being truncated. The
bottom bar
stacks its total above two full-width buttons. Touch targets are at
least 32–46px, and the layout tracks `visualViewport` so the Grand Total
and Complete Sale button stay above the soft keyboard.

Held upright, a phone renders the whole UI at 85% (`PHONE_SCALE` in the
viewport script in `index.html`): the page gets a proportionally wider
viewport and the browser shrinks it to fit, so every size, breakpoint and
measurement stays in one unit. The viewport also pins the zoom, so
tapping a field never zooms in (iOS still allows pinch zoom). Landscape
and tablets stay at 1:1.

Safe-area insets are honoured, so the notch and home indicator don't
overlap anything.

## Number pad (touch only)

On a touch device the line-item fields set `inputmode="none"`, so iOS
never raises its own keyboard; a built-in pad takes its place, docked
under the Grand Total so the running figure stays visible while typing.
It replaces the tab bar while open, the way a system keyboard would.

```
◀   ▲/▼   ▶
7 8 9  ⌫
4 5 6  ⧄     <- one cell, two keys: − and +
1 2 3  ⏎
0 0 .  ⏎
```

A short navigation strip runs across the top: ◀ ▶ step between fields,
▲ ▼ between rows. It is deliberately shallower than a key row — those
pixels come straight off the item list — so the stacked ▲/▼ halves are
wide and shallow rather than square.

Backspace deletes a character, and once the field is empty it steps back
to the previous one, following whichever entry flow is set (it reuses
Shift+Enter's rule rather than restating it).

The fourth-column cell holds **two** keys, divided corner to corner: `−`
in the lower-left triangle, `+` in the upper-right. `clip-path` clips
hit-testing as well as paint, so each half only answers taps inside its
own triangle, and the hairline between them is the gap the two clips
leave.

It used to be one key that guessed which sign you meant from where the
caret sat, because the discount chain needs both `+` (the separator) and
`−` (a negative percent, i.e. a surcharge) and there was only one key to
offer them on. Two keys say what they insert, so the guessing is gone.

A half greys out when the focused field would not take it, asked of that
field's own validator — the same one a typed character is checked
against — so a live key always inserts and a grey one never would:

| Field | `−` | `+` |
| --- | --- | --- |
| Qty | at the start only, for returns and refunds | never |
| Price | never — digits only | never |
| Discount | anywhere | anywhere |

Because that depends on the caret and not just the text, the pad also
listens for `selectionchange`: moving the caret with a tap or the
navigation strip re-checks both halves without changing a character.

Keys write through the same path a keystroke takes — validate against
the field's own pattern, set, dispatch `input` — and Enter dispatches a
real Enter keydown, so the whole Enter flow is reused rather than
reimplemented. A device with a physical keyboard never sees the pad and
keeps `inputmode="decimal"`.

**Showing and hiding.** Tapping any line-item field opens the pad, and a
small triangle at the right-hand end of the Grand Total line dismisses
or restores it by hand — pointing up to raise the pad, down to send it
away. Hiding also blurs the field, so tapping that same input again
brings the pad straight back — otherwise a field that still held focus
could never reopen it. Restoring returns to the field you were last in.

Two things keep that button reliable on iOS, and both were needed to
make it work on a real device:

- It does **not** cancel the default on `pointerdown`. Safari can drop
  the follow-up `click` when a pointer default is cancelled, which left
  the button dead.
- Focus landing on a button, the pad, or the body never dismisses the
  pad — only focus moving to another *text input* does. Otherwise the
  blur from pressing the button closed the pad first, so the click then
  saw it as already closed and reopened it, and the toggle looked inert.
  The state is also captured on press rather than read on click, so a
  focus change in between cannot invert the action.

Anything that moves focus reopens the pad, so completing a sale — which
refocuses the first Qty — leaves you ready to type the next one. The
sale pane tells the pad directly when it moves focus rather than relying
on the focus event alone, since iOS is choosy about honouring a
programmatic `focus()` outside a user gesture.

## Sums in fields

Qty and Price/Unit take any run of `+ - * /` (also `x`, `×`, `÷`), with
`*` and `/` worked before `+` and `-`; there are no brackets. A sum in Qty
stays as typed (`.05x.07x4` counts as 0.014) and is saved with the sale;
in Price it becomes its answer when you leave the field. In a discount
chain `+` starts the next link, and each link may be a sum of its own. The number pad has `+ − × ÷`.

## Reordering sales

Drag a sale by its No. column to move it. The log keeps the same numbers,
dealt out again in the new order, and Copy and Print follow it. The toast
offers Undo. On a phone that column takes the touch itself, so scroll the
list from anywhere else on a row.

## Undo

The last five deletes (a sale or a log), Clear Logs, moves and Clear
Entries can be taken back, newest first: from the toast, the **Undo**
button above the Total, or `Ctrl+Z`. A sale logged in the meantime that
would share a number moves to the end of the list. The history is
forgotten when the page is closed or reloaded.

## Keyboard

`Ctrl+Enter` completes the sale from anywhere, arrows move around the
grid, `Esc` clears with undo,
and `?` or `F1` shows the cheatsheet.

What `Enter` does depends on **Settings → Entry flow**:

**Row (Z)** — the desktop app's order, and the default. Enter walks
Qty → Price → down to the next line, creating it as it goes; Enter on
the last line's empty Price completes the sale. With discounts on, the
first line also stops at its Discount (Qty → Price → Discount → line 2),
so the chain is typed once and every line after it inherits it.

**Column (N)** — enter one column at a time. Enter walks straight down
the Qty column, appending rows as it goes. Leaving a Qty untouched and
pressing Enter means the quantities are done, so it hops to the top of
the Price column; Enter then walks down the prices, and Enter on the
trailing empty Price completes the sale.

`Shift+Enter` reverses whichever flow is active — back a field in Row,
back up the same column in Column. An empty Price part-way down the
column is a line the user chose to skip, so it steps over rather than
completing; only the trailing row ends the sale. The cheatsheet rewrites
itself to match the chosen flow.

## Locking Qty to 1

Press the **Qty** column heading to lock it, and again to unlock. While
locked, the Qty cells can't be selected and everything that would go to
one goes to the Price instead, so `Enter` walks price to price (line 1
still stops at its Discount when discounts are on). A line that already
has another quantity keeps it, so locking never changes a total. Unlock
to type a return (negative Qty) or a sum. The lock is
remembered between visits. On a phone the heading row shows just this
button.

## Discounts

The **Disc %** button in the top strip, beside PPN, shows or hides the
Discount column in one tap (the same setting as Settings → Line
discounts).

Turning it off also resets every discount not yet logged to none, and
turning it back on does not restore them. While editing a logged sale
that changes the sale's total; the ledger only changes if you save. A
logged sale opened while the column is already off keeps its discounts.

The per-line Discount field takes a `+`-separated chain of percents:
`10+5+3` compounds to `0.9 x 0.95 x 0.97`. A **negative** percent is a
surcharge rather than a discount — `-10` marks the line up by 10%, and
terms mix freely (`10+-5` is 10% off then 5% on).

Malformed fragments are skipped rather than rejected, so a chain stays
inert while it is half-typed: `-`, `--` and `5-3` all price as 1.0.

Discount is off the Enter path — Tab or the arrows reach it — and `Enter`
there walks straight down the Discount column. In **Row (Z)** flow the
first line is the exception: Enter on its Price lands in its Discount,
and Enter there moves on to line 2's Qty. So is the last
line in **Row (Z)** flow, where there is nothing below: Enter takes the
same step it takes on a price, starting the next line and landing in its
Qty (and only once the line is real, so a blank one never piles up rows).
**Column (N)** flow keeps walking the column to the end. Discount never
completes the sale in either flow; that is only ever the empty trailing
Price.

## PPN

Settings → **PPN** adds Indonesian VAT to the sale. With it on the bottom
bar breaks the figure down — Subtotal, PPN 11%, then a Grand Total that
*includes* the tax — and the logged sale carries the inclusive total. The
tax applies to what the customer actually pays, so it lands on the line
totals *after* any discount chain.

Each sale stores the **rate it was charged at**, not a yes/no flag. Two
things follow. Turning the toggle off later leaves sales already logged
exactly as they are, and re-opening one to edit it re-derives the same
tax rather than today's — a sale keeps its own history. And if the rate
itself ever changes, old sales keep the 11% they were charged; only
`PPN_RATE` in `js/core.js` (and `backend/money.py`) moves.

While you are editing a logged sale the breakdown follows *that sale's*
rate, not the setting: a taxed sale still shows its PPN with the toggle
off, and an untaxed one shows none with it on. The **PPN** button in the top
strip then acts on that sale alone, taxing or untaxing it when you save
the edit; the setting is left as it was.

## Storage

Everything lives in IndexedDB in the browser, which means **per-device,
per-browser** — the phone and the PC keep separate ledgers, and neither
sees the desktop app's SQLite file.

Settings → **Export** writes a JSON backup; **Import** replaces
everything in that browser with a backup's contents. That is how a
ledger moves between devices.

Import treats the file as untrusted — it is hand-editable, and a
truncated download looks just like a real one. The payload is parsed into
the shapes the stores expect before anything is written: rows that carry
no usable key, or that belong to a log or sale the file doesn't contain,
are dropped, and a total that isn't a number reads as 0 rather than
poisoning the ledger's arithmetic with NaN. If nothing usable comes out,
the import is refused and the existing ledger is left alone — the write
clears every store first, so a payload that failed halfway would
otherwise have already destroyed what it was meant to replace.

## Layout of the code

```
index.html            markup + the SVG icon sprite
css/theme.css         design tokens (port of qml/Theme.qml)
css/app.css           layout and components, both breakpoints
js/core.js            money/date rules (port of backend/{constants,discounts,money,dates}.py)
js/db.js              IndexedDB layer (port of backend/database.py)
js/store.js           view-models (port of backend/*_viewmodel.py, settings.py)
js/ui/common.js       toast, popup menus, modal dialogs
js/ui/salepane.js     sale entry     (port of SalePane.qml + LineItemRow.qml)
js/ui/ledgerpane.js   ledger         (port of LedgerPane.qml)
js/ui/numpad.js       in-app number pad for touch devices
js/ui/settings.js     settings drawer (port of SettingsDrawer.qml) + backup
js/ui/tween.js        number easing for the money readouts
js/app.js             bootstrap, theme, scale, shortcuts (port of Main.qml)
sw.js                 offline caching
serve.py              local/LAN dev server
```

## Tests

`tools/gen_fixture.py` runs the **real Python backend** over a spread of
inputs and writes what it produces to `tests/fixture.json`.
`tests/tests.html` then asserts the JavaScript agrees, case for case —
so the two implementations can't quietly drift on discount chains, date
parsing, or the ×1000 price rule.

```bash
python tools/gen_fixture.py
python serve.py
# then open http://localhost:8000/tests/tests.html
```

Regenerate the fixture whenever the Python rules change.

## Deliberate differences from the desktop app

- **Accent button text stays dark in both themes.** The Qt app paints it
  in `Theme.bg`, which in light mode is near-white on a mid-tone accent
  (~1.8:1). Every accent in the palette is light enough that dark text is
  the readable choice either way.
- **Export/import exists here and not there.** The desktop app has one
  SQLite file you can copy; browser storage needs an explicit way out.
- **No window-geometry persistence** — not a thing on the web.
