const form = document.querySelector('#tickerForm');
const input = document.querySelector('#tickerInput');
const statusBox = document.querySelector('#statusBox');
const resultSection = document.querySelector('#resultSection');
const metricsGrid = document.querySelector('#metricsGrid');
const totalScoreEl = document.querySelector('#totalScore');
const maxScoreEl = document.querySelector('#maxScore');
const scoreInterpretationEl = document.querySelector('#scoreInterpretation');
const tickerTitleEl = document.querySelector('#tickerTitle');
const lastUpdatedEl = document.querySelector('#lastUpdated');
const stockSourceEl = document.querySelector('#stockSource');
const debugOutputEl = document.querySelector('#debugOutput');
const copyButton = document.querySelector('#copyButton');

let latestResult = null;

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const ticker = cleanTicker(input.value);
  if (!ticker) return;
  await analyzeTicker(ticker);
});

copyButton.addEventListener('click', async () => {
  if (!latestResult) return;
  const lines = [
    `${latestResult.ticker} Stock Quality Score: ${latestResult.totalScore}/${latestResult.maxScore}`,
    '',
    ...latestResult.metrics.map((m) => `${m.metric}: ${m.value} | ${m.category} | Score ${m.score}/${m.maxScore}`),
  ];
  await navigator.clipboard.writeText(lines.join('\n'));
  copyButton.textContent = 'Copied';
  setTimeout(() => (copyButton.textContent = 'Copy summary'), 1400);
});

async function analyzeTicker(ticker) {
  setStatus(`Analyzing ${ticker}... This may take a few seconds because the tool is fetching live data.`, false);
  resultSection.classList.add('hidden');
  form.querySelector('button').disabled = true;

  try {
    const response = await fetch(`/api/analyze?ticker=${encodeURIComponent(ticker)}`);
    const rawText = await response.text();
    let data = null;

    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch (parseError) {
      throw new Error(`The backend returned non-JSON data. Status: ${response.status}. Preview: ${rawText.slice(0, 160) || 'empty response'}`);
    }

    if (!response.ok || !data || data.error) {
      throw new Error((data && data.error) || `Unable to analyze this ticker. Status: ${response.status}`);
    }

    latestResult = data;
    renderResult(data);
    statusBox.classList.add('hidden');
  } catch (error) {
    setStatus(error.message || 'Something went wrong. Try another ticker.', true);
  } finally {
    form.querySelector('button').disabled = false;
  }
}

function renderResult(data) {
  tickerTitleEl.textContent = data.ticker;
  totalScoreEl.textContent = data.totalScore;
  maxScoreEl.textContent = `/ ${data.maxScore}`;
  lastUpdatedEl.textContent = `Analyzed ${new Date(data.generatedAt).toLocaleString()}`;
  stockSourceEl.href = data.stockPageUrl;
  scoreInterpretationEl.textContent = getScoreInterpretation(data.totalScore, data.maxScore);

  metricsGrid.innerHTML = data.metrics.map(renderMetricCard).join('');
  debugOutputEl.textContent = JSON.stringify(data.debug || {}, null, 2);
  resultSection.classList.remove('hidden');
}

function renderMetricCard(metric) {
  const badgeClass = getBadgeClass(metric.category, metric.score, metric.maxScore);
  const scoreText = metric.score === null || metric.score === '' ? '-' : `${metric.score}/${metric.maxScore}`;
  const sourceLink = metric.source ? `<a class="metric-source" href="${metric.source}" target="_blank" rel="noopener">Source</a>` : '';

  return `
    <article class="metric-card">
      <div class="metric-top">
        <h3>${escapeHtml(metric.metric)}</h3>
        <span class="badge ${badgeClass}">${escapeHtml(metric.category || 'N/A')}</span>
      </div>
      <div class="metric-value">${escapeHtml(metric.value ?? 'N/A')}</div>
      <p class="metric-note">${escapeHtml(metric.notes || '')}</p>
      <div class="metric-bottom">
        <span class="metric-score">Score: ${escapeHtml(scoreText)}</span>
        ${sourceLink}
      </div>
    </article>
  `;
}

function getBadgeClass(category, score, maxScore) {
  if (!category || category === 'Info not available' || score === null || score === '') return 'na';
  if (maxScore === 1) return Number(score) >= 1 ? 'good' : 'bad';
  if (Number(score) >= 2) return 'good';
  if (Number(score) >= 1) return 'ok';
  return 'bad';
}

function getScoreInterpretation(score, maxScore) {
  const pct = maxScore ? score / maxScore : 0;
  if (pct >= 0.75) return 'Strong quality profile based on this scoring model.';
  if (pct >= 0.5) return 'Mixed profile. Some strengths, but worth checking weak areas.';
  return 'Weak profile based on this scoring model. Review carefully before going deeper.';
}

function setStatus(message, isError) {
  statusBox.textContent = message;
  statusBox.style.color = isError ? '#9b2727' : '#746a61';
  statusBox.classList.remove('hidden');
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}


function cleanTicker(value) {
  return String(value || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .toUpperCase();
}
