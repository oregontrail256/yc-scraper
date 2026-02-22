const express = require('express');
const puppeteer = require('puppeteer-core');
const AnthropicModule = require('@anthropic-ai/sdk');
const Anthropic = AnthropicModule.default || AnthropicModule;
const fs = require('fs');
const path = require('path');
const https = require('https');

const app = express();
app.use(express.json());
app.use(express.static('public'));

const INVESTMENT_FRAMEWORK = fs.readFileSync(
  path.join(__dirname, 'Mythos_Investment_Framework.md'),
  'utf-8'
);

// Algolia config (public, from YC's frontend)
const ALGOLIA_APP_ID = '45BWZJ1SGC';

// Batch code to full name mapping
function parseBatchFromUrl(url) {
  const match = url.match(/batch=([^&]+)/);
  if (!match) return null;
  const code = decodeURIComponent(match[1]);

  // If already a full name like "Winter 2024"
  if (code.includes(' ')) return code;

  // Convert short codes: W24 -> Winter 2024, S24 -> Summer 2024, F24 -> Fall 2024, Sp24 -> Spring 2024
  const seasonMap = { W: 'Winter', S: 'Summer', F: 'Fall', Sp: 'Spring' };
  const prefixMatch = code.match(/^(Sp|W|S|F)(\d{2})$/);
  if (prefixMatch) {
    const season = seasonMap[prefixMatch[1]];
    const year = '20' + prefixMatch[2];
    return `${season} ${year}`;
  }
  return code;
}

function algoliaQuery(apiKey, batchName, page = 0, hitsPerPage = 1000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      requests: [{
        indexName: 'YCCompany_production',
        params: `facetFilters=%5B%5B%22batch%3A${encodeURIComponent(batchName)}%22%5D%5D&hitsPerPage=${hitsPerPage}&page=${page}&query=`
      }]
    });

    const options = {
      hostname: '45bwzj1sgc-dsn.algolia.net',
      path: '/1/indexes/*/queries',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-algolia-application-id': ALGOLIA_APP_ID,
        'x-algolia-api-key': apiKey,
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error('Failed to parse Algolia response'));
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function getAlgoliaApiKey() {
  // Extract the Algolia API key from the YC page (it's embedded in the JS)
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  const page = await browser.newPage();

  let apiKey = '';
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('algolia.net')) {
      const match = url.match(/x-algolia-api-key=([^&]+)/);
      if (match) apiKey = match[1];
    }
  });

  await page.goto('https://www.ycombinator.com/companies', { waitUntil: 'networkidle2', timeout: 30000 });
  await browser.close();
  return apiKey;
}

async function scrapeFounders(browser, slug) {
  const page = await browser.newPage();
  try {
    await page.goto(`https://www.ycombinator.com/companies/${slug}`, {
      waitUntil: 'networkidle2',
      timeout: 20000
    });

    const founders = await page.evaluate(() => {
      const cards = document.querySelectorAll('.ycdc-card-new');
      const results = [];
      for (const card of cards) {
        const text = card.innerText;
        if (text.includes('Founded:') || text.includes('Batch:')) continue;

        const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
        const name = lines[0] || '';
        const title = lines[1] || '';
        const bio = lines.slice(2).join(' ');

        const linkedinLink = card.querySelector('a[href*="linkedin.com/in"]');
        const linkedin = linkedinLink ? linkedinLink.href : '';

        if (name) results.push({ name, title, linkedin, bio });
      }
      return results;
    });

    return founders;
  } catch (err) {
    console.error(`Error scraping founders for ${slug}:`, err.message);
    return [];
  } finally {
    await page.close();
  }
}

async function evaluateCompany(company) {
  const client = new Anthropic();

  const founderInfo = company.founders.length > 0
    ? company.founders.map(f => `${f.name} (${f.title}) - ${f.bio}`).join('\n')
    : 'No founder info available';

  const prompt = `You are an investment analyst for Mythos Ventures. Based on the investment framework and company info below, provide a brief investment evaluation.

KEY FRAMEWORK POINTS:
- Pre-seed/seed, $200K-$1M, <$20M post-money
- Priority: 1) Founder quality 2) Market opportunity 3) Post-AGI defensibility 4) Traction
- Seeks: deep tech, hardware, proprietary data moats, workflow lock-in, regulatory moats, network effects
- Avoids: pure software without moats, companies that can't survive advancing AI
- "Intelligence commoditizes, atoms don't"

COMPANY: ${company.name}
ONE-LINER: ${company.one_liner || ''}
DESCRIPTION: ${company.long_description || ''}
FOUNDERS:
${founderInfo}
INDUSTRY: ${(company.industries || []).join(', ')}
TAGS: ${(company.tags || []).join(', ')}
TEAM SIZE: ${company.team_size || 'Unknown'}
STAGE: ${company.stage || 'Unknown'}

Respond in exactly this format (keep evaluation to 2-3 sentences):
RECOMMENDATION: [INVEST / LEAN INVEST / MORE DILIGENCE / LEAN PASS / PASS]
EVALUATION: [your 2-3 sentence evaluation]`;

  const response = await client.messages.create({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 300,
    messages: [{ role: 'user', content: prompt }],
  });

  return response.content[0].text;
}

function toCSV(companies) {
  const escape = (field) => {
    const str = String(field || '').replace(/"/g, '""').replace(/\n/g, ' ');
    return `"${str}"`;
  };

  const header = ['Company Name', 'Founders', 'LinkedIn Profiles', 'Company Summary', 'Investment Evaluation'];
  const rows = companies.map(c => {
    const founderNames = (c.founders || []).map(f => f.name).join('; ');
    const linkedins = (c.founders || []).map(f => f.linkedin).filter(Boolean).join('; ') || 'N/A';
    const summary = c.one_liner || (c.long_description || '').slice(0, 200);
    return [
      escape(c.name),
      escape(founderNames),
      escape(linkedins),
      escape(summary),
      escape(c.evaluation || 'Error evaluating'),
    ].join(',');
  });

  return [header.map(h => `"${h}"`).join(','), ...rows].join('\n');
}

app.post('/api/scrape', async (req, res) => {
  const { url } = req.body;

  if (!url || !url.includes('ycombinator.com')) {
    return res.status(400).json({ error: 'Please provide a valid YC directory URL' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  const send = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  try {
    // Step 1: Get Algolia API key
    send({ type: 'status', message: 'Getting API key from YC...' });
    const apiKey = await getAlgoliaApiKey();
    if (!apiKey) throw new Error('Could not extract Algolia API key');

    // Step 2: Parse batch name from URL
    const batchName = parseBatchFromUrl(url);
    if (!batchName) throw new Error('Could not parse batch from URL. Use format like ?batch=W24 or ?batch=Winter+2024');

    send({ type: 'status', message: `Fetching companies for batch: ${batchName}...` });

    // Step 3: Fetch companies from Algolia
    const result = await algoliaQuery(apiKey, batchName);
    const companies = result.results[0].hits || [];

    if (companies.length === 0) {
      throw new Error(`No companies found for batch "${batchName}". Try a different batch code.`);
    }

    send({ type: 'status', message: `Found ${companies.length} companies. Scraping founder info...` });

    // Step 4: Scrape founder info from individual pages
    const browser = await puppeteer.launch({
      headless: true,
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });

    // Scrape founders in parallel batches of 5
    const founderBatchSize = 5;
    for (let i = 0; i < companies.length; i += founderBatchSize) {
      const batch = companies.slice(i, i + founderBatchSize);
      const founderResults = await Promise.all(
        batch.map(c => scrapeFounders(browser, c.slug))
      );
      batch.forEach((c, j) => { c.founders = founderResults[j]; });
      send({
        type: 'progress',
        message: `Scraped founders: ${Math.min(i + founderBatchSize, companies.length)}/${companies.length}`,
        current: Math.min(i + founderBatchSize, companies.length),
        total: companies.length,
        phase: 'founders',
      });
    }

    await browser.close();

    // Step 5: Evaluate companies with Claude
    send({ type: 'status', message: 'Evaluating companies against investment framework...' });

    const evalBatchSize = 5;
    for (let i = 0; i < companies.length; i += evalBatchSize) {
      const batch = companies.slice(i, i + evalBatchSize);
      const evals = await Promise.all(
        batch.map(c => evaluateCompany(c).catch(e => `Error: ${e.message}`))
      );
      batch.forEach((c, j) => { c.evaluation = evals[j]; });
      send({
        type: 'progress',
        message: `Evaluated: ${Math.min(i + evalBatchSize, companies.length)}/${companies.length}`,
        current: Math.min(i + evalBatchSize, companies.length),
        total: companies.length,
        phase: 'evaluation',
      });
    }

    // Step 6: Generate CSV
    const csv = toCSV(companies);
    send({ type: 'complete', csv, count: companies.length });

  } catch (err) {
    send({ type: 'error', message: err.message });
  } finally {
    res.end();
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`YC Scraper running at http://localhost:${PORT}`);
});
