/**
 * newsScoringRules.js — deterministic, no-LLM fallback scoring.
 *
 * Purpose: news must still be classified when ANTHROPIC_API_KEY is absent or
 * Claude fails. This is intentionally conservative and transparent: it scores
 * headline/category keywords, labels itself rules-v1, and never invents sectors
 * or stocks. It is a triage layer, not a replacement for fundamental analysis.
 */

'use strict';

const MODEL = 'rules-v1';

const CATEGORY_PRIORS = {
  Earnings:             { impact: 58, confidence: 66, relevance: 62, urgency: 'Short-Term' },
  'Bulk Deal':          { impact: 52, confidence: 62, relevance: 52, urgency: 'Short-Term' },
  'Block Deal':         { impact: 52, confidence: 62, relevance: 52, urgency: 'Short-Term' },
  'Insider Buying':     { impact: 60, confidence: 66, relevance: 60, urgency: 'Short-Term' },
  'Insider Selling':    { impact: 60, confidence: 66, relevance: 60, urgency: 'Short-Term' },
  'Corporate Action':   { impact: 48, confidence: 64, relevance: 45, urgency: 'Short-Term' },
  'Shareholding Change':{ impact: 42, confidence: 58, relevance: 40, urgency: 'Background' },
  'Credit Rating':      { impact: 55, confidence: 64, relevance: 55, urgency: 'Short-Term' },
  General:              { impact: 26, confidence: 38, relevance: 24, urgency: 'Background' },
};

const POSITIVE = [
  'beats', 'beat estimates', 'record profit', 'profit rises', 'profit jumps',
  'net profit up', 'revenue up', 'revenue rises', 'order win', 'wins order',
  'bags order', 'new order', 'contract win', 'acquisition', 'acquires',
  'merger', 'upgrade', 'raises guidance', 'guidance raised', 'buyback',
  'bonus issue', 'dividend', 'expansion', 'capex', 'partnership', 'approval',
  'approved', 'strong growth', 'surge', 'jumps', 'highest', 'all-time high',
  'record high', 'turnaround', 'debt reduction', 'stake buy',
];

const NEGATIVE = [
  'misses', 'missed estimates', 'profit falls', 'profit drops', 'net loss',
  'loss widens', 'revenue falls', 'revenue declines', 'downgrade',
  'cuts guidance', 'guidance cut', 'resigns', 'resignation', 'default',
  'probe', 'penalty', 'fraud', 'recall', 'layoff', 'shutdown', 'strike',
  'ban', 'warning', 'weak', 'slump', 'crash', 'falls', 'declines', 'stake sale',
];

const HIGH_IMPACT = [
  'breaking', 'board approves', 'open offer', 'delisting', 'insolvency',
  'bankruptcy', 'default', 'fraud', 'sebi', 'rbi', 'merger', 'acquisition',
];

const SECTOR_KEYWORDS = [
  ['Banking',        /\b(bank|banking|npa|deposit|credit growth)\b/i],
  ['NBFC',           /\b(nbfc|non-banking financial|microfinance|gold loan)\b/i],
  ['Housing Finance',/\b(housing finance|home loan|mortgage)\b/i],
  ['Insurance',      /\b(insurance|insurer|premium)\b/i],
  ['IT',             /\b(it sector|it services|information technology|software|technology|cloud|digital services|deal win)\b/i],
  ['Pharma',         /\b(pharma|drug|usfda|anda|formulation|medicine)\b/i],
  ['Healthcare',     /\b(hospital|healthcare|diagnostic|clinic)\b/i],
  ['Auto',           /\b(auto|automobile|car|vehicle|ev|electric vehicle|two-wheeler)\b/i],
  ['Auto Ancillary', /\b(auto component|auto ancillary|tyre|battery|ancillary)\b/i],
  ['Metals',         /\b(steel|aluminium|aluminum|copper|zinc|metal|mining)\b/i],
  ['Energy',         /\b(oil|gas|refinery|refining|crude|petroleum|energy)\b/i],
  ['Power',          /\b(power|electricity|renewable|solar|wind energy|transmission)\b/i],
  ['FMCG',           /\b(fmcg|consumer goods|foods|beverage|personal care)\b/i],
  ['Retail',         /\b(retail|store|q-commerce|supermarket)\b/i],
  ['Realty',         /\b(realty|real estate|housing|property|residential)\b/i],
  ['Infra',          /\b(infrastructure|infra|road|highway|bridge|construction)\b/i],
  ['Cement',         /\b(cement|clinker)\b/i],
  ['Chemicals',      /\b(chemical|specialty chemical|dye|pigment)\b/i],
  ['Textiles',       /\b(textile|apparel|garment|yarn|fabric)\b/i],
  ['Telecom',        /\b(telecom|spectrum|subscriber|tower)\b/i],
  ['Defence',        /\b(defence|defense|missile|arms|military)\b/i],
  ['Aviation',       /\b(aviation|airline|aircraft|airport)\b/i],
  ['Logistics',      /\b(logistics|freight|shipping|port|warehouse)\b/i],
  ['Media',          /\b(media|broadcast|entertainment|film|ott)\b/i],
  ['Capital Goods',  /\b(capital goods|equipment|machinery|industrial)\b/i],
  ['Agri',           /\b(agri|fertiliser|fertilizer|seed|crop)\b/i],
  ['Agrochem',       /\b(pesticide|agrochem|crop protection)\b/i],
];

function clamp(n, min = 0, max = 100) {
  return Math.max(min, Math.min(max, Math.round(n)));
}

function matches(text, terms) {
  return terms.filter(term => text.includes(term));
}

/**
 * @param {Object} item  { title, summary, category, symbol, company_name }
 * @param {Object} opts  { sectors?: string[], universeSymbols?: Set<string> }
 * @returns {Object|null} same shape as Claude scoring, ai_model = rules-v1
 */
function score(item, opts = {}) {
  if (!item || !item.title) return null;

  const title   = String(item.title || '');
  const summary = String(item.summary || '');
  const text    = `${title} ${summary}`.toLowerCase();
  const category = CATEGORY_PRIORS[item.category] ? item.category : 'General';
  const prior   = CATEGORY_PRIORS[category];

  const pos = matches(text, POSITIVE);
  const neg = matches(text, NEGATIVE);
  const hot = matches(text, HIGH_IMPACT);

  // Conservative: keyword hits nudge the prior, they do not dominate it.
  const direction = pos.length - neg.length;
  let impact = prior.impact + Math.max(-22, Math.min(22, direction * 5));
  if (hot.length) impact += Math.min(12, hot.length * 6);
  if (item.symbol) impact += 4;
  if (summary) impact += 2;
  if (category === 'General') impact -= 6;
  impact = clamp(impact, 5, 95);

  let sentiment = 'Neutral';
  if (direction > 0) sentiment = 'Bullish';
  else if (direction < 0) sentiment = 'Bearish';
  else if (category === 'Insider Buying') sentiment = 'Bullish';
  else if (category === 'Insider Selling') sentiment = 'Bearish';
  else if (/\bdowngrade\b/i.test(text)) sentiment = 'Bearish';
  else if (/\bupgrade\b/i.test(text)) sentiment = 'Bullish';

  let urgency = prior.urgency;
  if (hot.length || /\b(today|now|immediately|breaking)\b/i.test(text)) urgency = 'Immediate';
  else if (category === 'Corporate Action') urgency = 'Long-Term';

  const confidence = clamp(
    prior.confidence + Math.min(15, (pos.length + neg.length) * 3) - (category === 'General' ? 10 : 0),
    25,
    82
  );

  const relevance = clamp(prior.relevance + Math.max(-10, Math.min(15, direction * 4)), 5, 90);

  const sectors = [];
  for (const [sector, re] of SECTOR_KEYWORDS) {
    if (re.test(text) && !sectors.includes(sector)) sectors.push(sector);
  }
  const allowed = Array.isArray(opts.sectors) ? new Set(opts.sectors) : null;
  const affectedSectors = allowed ? sectors.filter(s => allowed.has(s)) : sectors;

  const stocks = new Set();
  const primary = String(item.symbol || '').toUpperCase().replace(/\.NS$/, '');
  if (primary) stocks.add(primary);

  // Only accept uppercase tokens that are definitely in the known universe.
  if (opts.universeSymbols instanceof Set || (opts.universeSymbols && typeof opts.universeSymbols.has === 'function')) {
    const tokens = title.match(/\b[A-Z][A-Z0-9&]{2,14}\b/g) || [];
    for (const token of tokens) {
      if (opts.universeSymbols.has(token)) stocks.add(token);
    }
    for (const sym of [...stocks]) {
      if (!opts.universeSymbols.has(sym)) stocks.delete(sym);
    }
  }

  const keywordSummary = [...new Set([...pos, ...neg, ...hot])].slice(0, 5).join(', ');
  const why = keywordSummary
    ? `Rules-based assessment (${MODEL}): ${category} headline with matched terms: ${keywordSummary}. Not an LLM judgement.`
    : `Rules-based assessment (${MODEL}): ${category} headline with no strong directional keywords. Not an LLM judgement.`;

  const implication = sentiment === 'Neutral'
    ? 'Context only; confirm with price, volume and the stock\'s own trend before acting.'
    : `${sentiment} tilt from headline rules only; verify with price/volume confirmation and risk limits before acting.`;

  return {
    impact_score:        impact,
    confidence,
    trading_relevance:   relevance,
    sentiment,
    urgency,
    why_it_matters:      why.slice(0, 500),
    trading_implication: implication.slice(0, 500),
    affected_sectors:    affectedSectors,
    affected_stocks:     [...stocks],
    ai_model:            MODEL,
  };
}

module.exports = { score, MODEL, CATEGORY_PRIORS };
