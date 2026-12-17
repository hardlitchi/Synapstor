import { TABLE_CORE_JS } from './tableSort'

/**
 * 書き出す HTML（文書・スライド）の表に「並べ替え・絞り込み」を付ける script の部分（decisions §41）。
 *
 * shareHtml.ts の EXPORT_SCRIPT と shareSlidesHtml.ts の EXPORT_SLIDE_SCRIPT の後ろに連結して、
 * <script> を 1 本・CSP の hash を 1 つのまま保つ（docs/design/sharing.md §4）。
 * 形と文言は画面の tableControls.ts と同じにする（見た目は app.css の `.prose .table-*` を書き出しに持っていく）。
 *
 * - 書き出しの sanitize は button・input を本文から落とすので、部品は開いたときにこの script が DOM API で作る。
 *   script の動かない場所（メールのプレビュー・印刷用の iframe）では何も足さず、元の表のまま読める。
 * - セルの文字は textContent で読むだけで、innerHTML に戻さない。絞り込みは部分一致（正規表現にしない）。
 * - 並べた・絞り込んだ状態で印刷すると、その順・その行で紙に出る。注記（.table-tools-note）を紙にだけ出す。
 *
 * 1 文字でも変えると両方の CSP hash が変わる。shareHtml.test.ts・shareSlidesHtml.test.ts が示す値に直す。
 */
export const EXPORT_TABLE_JS = `(function () {
  ${TABLE_CORE_JS}
  var MIN_ROWS = 5, MAX_ROWS = 2000;
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }
  function btn(cls, text) {
    var b = el('button', cls, text);
    b.type = 'button';
    return b;
  }
  function attach(table) {
    if (table.querySelector('table') || table.querySelector('[colspan], [rowspan]')) return;
    if (table.parentNode.closest && table.parentNode.closest('table')) return;
    var thead = table.tHead;
    if (!thead || thead.rows.length !== 1 || table.tBodies.length !== 1) return;
    var tbody = table.tBodies[0];
    var ths = Array.prototype.slice.call(thead.rows[0].cells);
    var rows = Array.prototype.slice.call(tbody.rows);
    if (!ths.length || rows.length < MIN_ROWS || rows.length > MAX_ROWS) return;
    var cells = [], i, j;
    for (i = 0; i < rows.length; i++) {
      if (rows[i].cells.length !== ths.length) return;
      var r = [];
      for (j = 0; j < rows[i].cells.length; j++) r.push(rows[i].cells[j].textContent || '');
      cells.push(r);
    }
    var state = { open: false, col: null, dir: null, query: '' };
    var tools = el('div', 'table-tools');
    var toggle = btn('table-tools-toggle', '並べ替え・絞り込み');
    var panel = el('div', 'table-tools-panel');
    var search = el('input', 'table-tools-search');
    search.type = 'search';
    search.placeholder = '表の中を絞り込む';
    search.setAttribute('aria-label', '表の中を絞り込む');
    search.autocomplete = 'off';
    var count = el('span', 'table-tools-count');
    count.setAttribute('aria-live', 'polite');
    var reset = btn('table-tools-reset', '元の順に戻す');
    panel.appendChild(search);
    panel.appendChild(count);
    panel.appendChild(reset);
    tools.appendChild(toggle);
    tools.appendChild(panel);
    var note = el('p', 'table-tools-note');
    table.parentNode.insertBefore(tools, table);
    table.parentNode.insertBefore(note, table);
    var sortButtons = [], labels = [];
    for (i = 0; i < ths.length; i++) labels.push(tsNorm(ths[i].textContent || '') || (i + 1) + ' 列目');
    function label(c) { return labels[c]; }
    function place() {
      ths.forEach(function (th, c) {
        var b;
        if (th.querySelector('a, button, input')) {
          b = btn('table-sort table-sort-mark-only', '');
        } else {
          b = btn('table-sort', '');
          while (th.firstChild) b.appendChild(th.firstChild);
        }
        th.appendChild(b);
        b.appendChild(el('span', 'table-sort-mark'));
        b.lastChild.setAttribute('aria-hidden', 'true');
        b.setAttribute('aria-label', label(c) + 'で並べ替え');
        b.addEventListener('click', function () {
          if (state.col !== c) { state.col = c; state.dir = 'asc'; }
          else {
            state.dir = state.dir === 'asc' ? 'desc' : state.dir === 'desc' ? null : 'asc';
            if (!state.dir) state.col = null;
          }
          update();
        });
        sortButtons.push(b);
      });
    }
    function unplace() {
      sortButtons.forEach(function (b) {
        var th = b.parentNode;
        b.removeChild(b.lastChild);
        if (!/table-sort-mark-only/.test(b.className)) while (b.firstChild) th.insertBefore(b.firstChild, b);
        th.removeChild(b);
        th.removeAttribute('aria-sort');
      });
      sortButtons = [];
    }
    function update() {
      toggle.setAttribute('aria-expanded', String(state.open));
      panel.hidden = !state.open;
      tools.classList.toggle('is-open', state.open);
      table.classList.toggle('table-sortable', state.open);
      if (!state.open) { state.col = null; state.dir = null; state.query = ''; }
      if (state.open && !sortButtons.length) place();
      if (!state.open && sortButtons.length) unplace();
      var column = [], k;
      if (state.col !== null) for (k = 0; k < cells.length; k++) column.push(cells[k][state.col] || '');
      var order = tsOrder(state.col !== null ? column : cells.map(function () { return ''; }), state.col !== null ? state.dir : null);
      var frag = document.createDocumentFragment();
      for (k = 0; k < order.length; k++) frag.appendChild(rows[order[k]]);
      tbody.appendChild(frag);
      var terms = tsTerms(state.query), shown = 0;
      for (k = 0; k < rows.length; k++) {
        var hit = tsMatch(cells[k], terms);
        rows[k].hidden = !hit;
        if (hit) shown++;
      }
      table.classList.toggle('table-tools-filtering', terms.length > 0);
      if (search.value !== state.query) search.value = state.query;
      ths.forEach(function (th, c) {
        if (!state.open) return;
        var dir = state.col === c ? state.dir : null;
        if (dir) th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
        var mark = sortButtons[c] && sortButtons[c].lastChild;
        if (mark) mark.textContent = dir === 'asc' ? '▲' : dir === 'desc' ? '▼' : '↕';
      });
      var sortedBy = state.col !== null && state.dir ? label(state.col) + ' ' + (state.dir === 'asc' ? '昇順' : '降順') : '';
      var parts = [terms.length ? shown + ' / ' + rows.length + ' 件' : rows.length + ' 件'];
      if (sortedBy) parts.push(sortedBy);
      count.textContent = parts.join('・');
      var noteParts = [];
      if (terms.length) noteParts.push('絞り込み中: ' + rows.length + ' 件中 ' + shown + ' 件');
      if (sortedBy) noteParts.push('並べ替え: ' + sortedBy);
      note.textContent = noteParts.join('・');
      reset.disabled = !state.dir && !terms.length;
    }
    toggle.addEventListener('click', function () { state.open = !state.open; update(); });
    search.addEventListener('input', function () { state.query = search.value; update(); });
    reset.addEventListener('click', function () { state.col = null; state.dir = null; state.query = ''; update(); });
    update();
  }
  var tables = document.querySelectorAll('.prose table');
  for (var t = 0; t < tables.length; t++) attach(tables[t]);
})();`
