/**
 * screenerParser.js — pure HTML -> structured fundamentals parser.
 *
 * Source: Screener.in public company page (consolidated first, standalone
 * fallback). Only values actually rendered on the fetched page are returned;
 * missing rows/columns stay null. No estimates or interpolation.
 */

'use strict';

const cheerio = require('cheerio');

function clean(value) {
  return String(value == null ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLabel(value) {
  return clean(value)
    .replace(/\s*\+\s*$/, '')
    .replace(/&nbsp;?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toNumber(raw) {
  if (raw == null) return null;
  let s = clean(raw)
    .replace(/[₹,]/g, '')
    .replace(/%/g, '')
    .replace(/\bCr\.?/gi, '')
    .replace(/\bRs\.?/gi, '')
    .trim();
  if (!s || s === '-' || s === '—' || s === '--') return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/\s+/g, '');
  if (!/^[+-]?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

function parseTopRatios($) {
  const out = {};
  const numbersByName = {};

  $('#top-ratios li').each((_, li) => {
    const $li = $(li);
    const name = clean($li.find('.name').text());
    if (!name) return;
    const numbers = $li.find('.number').map((__, n) => clean($(n).text())).get();
    numbersByName[name.toLowerCase()] = numbers;
    const first = numbers.length ? toNumber(numbers[0]) : null;

    switch (name.toLowerCase()) {
      case 'market cap':
        out.marketCapCr = first;
        break;
      case 'current price':
        out.currentPrice = first;
        break;
      case 'high / low':
        out.high52 = numbers.length > 0 ? toNumber(numbers[0]) : null;
        out.low52 = numbers.length > 1 ? toNumber(numbers[1]) : null;
        break;
      case 'stock p/e':
        out.pe = first;
        break;
      case 'book value':
        out.bookValue = first;
        break;
      case 'dividend yield':
        out.dividendYieldPct = first;
        break;
      case 'roce':
        out.rocePct = first;
        break;
      case 'roe':
        out.roePct = first;
        break;
      case 'face value':
        out.faceValue = first;
        break;
      case 'pledged percentage':
        out.pledgedPct = first;
        break;
      default:
        break;
    }
  });

  return { metrics: out, numbersByName };
}

function readTable($, table) {
  if (!table || !$(table).length) return { periods: [], rows: {} };
  const $table = $(table);

  const headerRow = $table.find('thead tr').first();
  const headerCells = (headerRow.length ? headerRow.find('th, td') : $table.find('tr').first().find('th, td')).toArray();
  const periods = headerCells.slice(1).map((th) => {
    const $th = $(th);
    const date = $th.attr('data-date-key') || null;
    return { label: clean($th.text()), date };
  });

  const rows = {};
  $table.find('tbody tr').each((_, tr) => {
    const cells = $(tr).children('th, td').toArray();
    if (cells.length < 2) return;
    const label = normalizeLabel($(cells[0]).text());
    if (!label) return;
    const values = periods.map((_, i) => {
      const cell = cells[i + 1];
      return cell ? toNumber($(cell).text()) : null;
    });
    rows[label] = values;
  });

  return { periods, rows };
}

function parseRanges($) {
  const out = {};
  $('table.ranges-table').each((_, table) => {
    const $table = $(table);
    const heading = clean($table.find('th').first().text()).toLowerCase();
    if (!heading) return;
    const values = {};
    $table.find('tr').each((__, tr) => {
      const cells = $(tr).find('td');
      if (cells.length < 2) return;
      const label = clean($(cells[0]).text()).toLowerCase();
      const value = toNumber($(cells[1]).text());
      if (label.startsWith('10 year')) values.y10 = value;
      else if (label.startsWith('5 year')) values.y5 = value;
      else if (label.startsWith('3 year')) values.y3 = value;
      else if (label.startsWith('ttm')) values.ttm = value;
      else if (label.startsWith('1 year')) values.y1 = value;
      else if (label.startsWith('last year')) values.lastYear = value;
    });
    out[heading] = values;
  });
  return out;
}

function parseShareholding($) {
  const quarterly = readTable($, $('#quarterly-shp table').first());
  const yearly = readTable($, $('#yearly-shp table').first());
  return { quarterly, yearly };
}

function parseIndustryPe($) {
  const $table = $('#peers table.data-table').first();
  if (!$table.length) return null;

  const trs = $table.find('tr').toArray();
  let headerCells = null;
  let medianCells = null;

  for (const tr of trs) {
    const $tr = $(tr);
    const cells = $tr.children('th, td').toArray();
    if (cells.length < 2) continue;
    const isHeader = cells.every((c) => $(c).is('th'));
    if (isHeader && !headerCells) {
      headerCells = cells;
      continue;
    }
    const first = clean($(cells[0]).text());
    if (/^median\b/i.test(first)) medianCells = cells;
  }

  if (!headerCells || !medianCells) return null;

  let peIdx = -1;
  for (let i = 0; i < headerCells.length; i++) {
    const label = clean($(headerCells[i]).text());
    if (/price\s+to\s+earning/i.test(label) || /(^|[\s/])P\/E([\s/]|$)/i.test(label)) {
      if (!/PEG/i.test(label)) {
        peIdx = i;
        break;
      }
    }
  }

  if (peIdx < 0 || peIdx >= medianCells.length) return null;
  const value = toNumber($(medianCells[peIdx]).text());
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse Screener company HTML.
 * @param {string} html
 * @param {string} symbol
 * @returns {Object}
 */
function parseScreenerHtml(html, symbol) {
  if (typeof html !== 'string' || !html.trim()) {
    const err = new Error('empty Screener HTML');
    err.code = 'PARSER_EMPTY';
    throw err;
  }
  if (/too many requests|too many attempts/i.test(html.slice(0, 5000)) && !/id=["']top-ratios["']/.test(html)) {
    const err = new Error('Screener rate limit page');
    err.code = 'RATE_LIMITED';
    throw err;
  }

  const $ = cheerio.load(html);
  const top = parseTopRatios($);
  const hasCompanySections = $('#top-ratios').length > 0 || $('#profit-loss').length > 0;
  if (!hasCompanySections) {
    const err = new Error('Screener company page not recognized');
    err.code = 'PAGE_UNRECOGNIZED';
    throw err;
  }

  const ranges = parseRanges($);
  return {
    symbol: String(symbol || '').toUpperCase(),
    name: clean($('#company-info h1').text()) || clean($('h1').first().text()) || null,
    consolidated: /consolidated/i.test(clean($('#profit-loss .sub').first().text())),
    metrics: top.metrics,
    ranges,
    quarters: readTable($, $('#quarters table').first()),
    profitLoss: readTable($, $('#profit-loss table').first()),
    balanceSheet: readTable($, $('#balance-sheet table').first()),
    cashFlow: readTable($, $('#cash-flow table').first()),
    ratios: readTable($, $('#ratios table').first()),
    shareholding: parseShareholding($),
    industryPe: parseIndustryPe($),
  };
}

module.exports = {
  parseScreenerHtml,
  toNumber,
  clean,
  readTable,
};
