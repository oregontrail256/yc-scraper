if (!globalThis.fetch) {
  const nodeFetch = require('node-fetch');
  globalThis.fetch = nodeFetch;
  globalThis.Headers = nodeFetch.Headers;
  globalThis.Request = nodeFetch.Request;
  globalThis.Response = nodeFetch.Response;
}
if (!globalThis.FormData) {
  const { FormData, File, Blob } = require('formdata-node');
  globalThis.FormData = FormData;
  globalThis.File = File;
  globalThis.Blob = Blob;
}
require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const puppeteer = require('puppeteer-core');
const AnthropicModule = require('@anthropic-ai/sdk');
const Anthropic = AnthropicModule.default || AnthropicModule;
const fs = require('fs');
const path = require('path');
const https = require('https');

const IS_CONTAINER = !!process.env.CHROME_EXECUTABLE_PATH;
const CHROME_PATH = process.env.CHROME_EXECUTABLE_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PUPPETEER_ARGS = IS_CONTAINER
  ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  : [];

const RESULTS_DIR = path.join(__dirname, 'results');
if (!fs.existsSync(RESULTS_DIR)) fs.mkdirSync(RESULTS_DIR);

const COMPANIES_DB_PATH = path.join(RESULTS_DIR, 'evaluated-companies.json');
function loadCompaniesDB() {
  if (fs.existsSync(COMPANIES_DB_PATH)) {
    return JSON.parse(fs.readFileSync(COMPANIES_DB_PATH, 'utf-8'));
  }
  // Migrate from old spc-evaluated.json if it exists
  const oldPath = path.join(RESULTS_DIR, 'spc-evaluated.json');
  if (fs.existsSync(oldPath)) {
    const old = JSON.parse(fs.readFileSync(oldPath, 'utf-8'));
    const migrated = {};
    for (const [slug, entry] of Object.entries(old)) {
      const key = `spc:${slug}`;
      migrated[key] = { ...entry, source: 'spc' };
    }
    fs.writeFileSync(COMPANIES_DB_PATH, JSON.stringify(migrated, null, 2));
    return migrated;
  }
  return {};
}
function saveCompaniesDB(data) {
  fs.writeFileSync(COMPANIES_DB_PATH, JSON.stringify(data, null, 2));
}

const app = express();
app.use(express.json());

// --- Auth middleware ---
const APP_PASSWORD = process.env.APP_PASSWORD;

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

if (APP_PASSWORD) {
  const passwordHash = hashPassword(APP_PASSWORD);

  // Login endpoint (must be before auth middleware)
  app.post('/api/login', (req, res) => {
    const { password } = req.body;
    if (!password || hashPassword(password) !== passwordHash) {
      return res.status(401).json({ error: 'Invalid password' });
    }
    res.cookie('session', passwordHash, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    });
    res.json({ ok: true });
  });

  // Serve login page without auth
  app.get('/login.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
  });

  // Auth check for everything else
  app.use((req, res, next) => {
    const cookies = {};
    (req.headers.cookie || '').split(';').forEach(c => {
      const [key, ...rest] = c.trim().split('=');
      if (key) cookies[key] = rest.join('=');
    });
    const sessionValue = cookies.session;

    if (sessionValue === passwordHash) {
      return next();
    }

    // API routes get 401, page requests get redirected
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return res.redirect('/login.html');
  });
}

app.use(express.static('public'));

const INVESTMENT_FRAMEWORK = fs.readFileSync(
  path.join(__dirname, 'Mythos_Investment_Framework.md'),
  'utf-8'
);

// Algolia config (public client-side keys from YC's frontend)
const ALGOLIA_APP_ID = '45BWZJ1SGC';
const ALGOLIA_API_KEY = 'ZjA3NWMwMmNhMzEwZmMxOThkZDlkMjFmNDAwNTNjNjdkZjdhNWJkOWRjMThiODQwMjUyZTVkYjA4YjFlMmU2YnJlc3RyaWN0SW5kaWNlcz0lNUIlMjJZQ0NvbXBhbnlfcHJvZHVjdGlvbiUyMiUyQyUyMllDQ29tcGFueV9CeV9MYXVuY2hfRGF0ZV9wcm9kdWN0aW9uJTIyJTVEJnRhZ0ZpbHRlcnM9JTVCJTIyeWNkY19wdWJsaWMlMjIlNUQmYW5hbHl0aWNzVGFncz0lNUIlMjJ5Y2RjJTIyJTVE';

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


async function scrapeFounders(browser, slug) {
  const page = await browser.newPage();
  try {
    await page.goto(`https://www.ycombinator.com/companies/${slug}`, {
      waitUntil: 'networkidle2',
      timeout: 20000
    });

    const result = await page.evaluate(() => {
      // Find the "Active Founders" section and only scrape cards within it
      let foundersContainer = null;
      const allEls = document.querySelectorAll('*');
      for (const el of allEls) {
        if (el.childElementCount === 0 && el.textContent.trim() === 'Active Founders') {
          // The founders cards are siblings of this element's parent
          foundersContainer = el.parentElement;
          break;
        }
      }

      const founders = [];
      if (foundersContainer) {
        const cards = foundersContainer.querySelectorAll('.ycdc-card-new');
        for (const card of cards) {
          const text = card.innerText;
          if (text.includes('Founded:') || text.includes('Batch:')) continue;

          const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
          const name = lines[0] || '';
          const title = lines[1] || '';
          const bio = lines.slice(2).join(' ');

          const linkedinLink = card.querySelector('a[href*="linkedin.com/in"]');
          const linkedin = linkedinLink ? linkedinLink.href : '';

          if (name) founders.push({ name, title, linkedin, bio });
        }
      }

      // Extract company website URL from the page
      const allLinks = [...document.querySelectorAll('a')];
      const websiteLink = allLinks.find(a => {
        const href = a.href || '';
        return href.startsWith('http') &&
          !href.includes('ycombinator.com') &&
          !href.includes('linkedin.com') &&
          !href.includes('twitter.com') &&
          !href.includes('x.com') &&
          !href.includes('github.com') &&
          !href.includes('crunchbase.com');
      });
      const websiteUrl = websiteLink ? websiteLink.href : '';

      return { founders, websiteUrl };
    });

    return result;
  } catch (err) {
    console.error(`Error scraping founders for ${slug}:`, err.message);
    return { founders: [], websiteUrl: '' };
  } finally {
    await page.close();
  }
}

// --- LinkedIn scraping ---
const LINKEDIN_EMAIL = process.env.LINKEDIN_EMAIL;
const LINKEDIN_PASSWORD = process.env.LINKEDIN_PASSWORD;

async function loginToLinkedIn(browser) {
  if (!LINKEDIN_EMAIL || !LINKEDIN_PASSWORD) return null;
  const page = await browser.newPage();
  try {
    await page.goto('https://www.linkedin.com/login', { waitUntil: 'networkidle2', timeout: 20000 });
    await page.type('#username', LINKEDIN_EMAIL, { delay: 50 });
    await page.type('#password', LINKEDIN_PASSWORD, { delay: 50 });
    await page.click('button[type="submit"]');
    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 });
    // Check if login succeeded by looking for the feed or nav
    const loggedIn = await page.evaluate(() => {
      return !!document.querySelector('[data-test-global-nav]') || !!document.querySelector('.global-nav');
    });
    if (!loggedIn) {
      console.error('LinkedIn login may have failed (possible verification required)');
    }
    await page.close();
    return loggedIn;
  } catch (err) {
    console.error('LinkedIn login error:', err.message);
    await page.close();
    return false;
  }
}

async function scrapeLinkedInProfile(browser, linkedinUrl) {
  if (!linkedinUrl) return '';
  const page = await browser.newPage();
  try {
    await page.goto(linkedinUrl, { waitUntil: 'networkidle2', timeout: 15000 });
    const profile = await page.evaluate(() => {
      const getText = (sel) => {
        const el = document.querySelector(sel);
        return el ? el.innerText.trim() : '';
      };

      const headline = getText('.text-body-medium.break-words') || getText('h2.mt1');
      const about = getText('#about ~ div .inline-show-more-text') || '';

      // Experience entries
      const expSection = document.querySelector('#experience')?.closest('section');
      const experiences = [];
      if (expSection) {
        const items = expSection.querySelectorAll('li.artdeco-list__item');
        for (const item of [...items].slice(0, 5)) {
          const text = item.innerText.trim().replace(/\n+/g, ' | ').substring(0, 200);
          if (text) experiences.push(text);
        }
      }

      // Education entries
      const eduSection = document.querySelector('#education')?.closest('section');
      const education = [];
      if (eduSection) {
        const items = eduSection.querySelectorAll('li.artdeco-list__item');
        for (const item of [...items].slice(0, 3)) {
          const text = item.innerText.trim().replace(/\n+/g, ' | ').substring(0, 150);
          if (text) education.push(text);
        }
      }

      return [
        headline ? `Headline: ${headline}` : '',
        about ? `About: ${about.substring(0, 500)}` : '',
        experiences.length ? `Experience: ${experiences.join('; ')}` : '',
        education.length ? `Education: ${education.join('; ')}` : '',
      ].filter(Boolean).join('\n');
    });
    return profile;
  } catch (err) {
    console.error(`Error scraping LinkedIn ${linkedinUrl}:`, err.message);
    return '';
  } finally {
    await page.close();
  }
}

async function scrapeFounderLinkedIns(browser, founders, send) {
  const foundersWithLinkedIn = founders.filter(f => f.linkedin);
  if (foundersWithLinkedIn.length === 0) return;

  for (let i = 0; i < foundersWithLinkedIn.length; i++) {
    const f = foundersWithLinkedIn[i];
    f.linkedinProfile = await scrapeLinkedInProfile(browser, f.linkedin);
    if (send) {
      send({
        type: 'progress',
        message: `Scraped LinkedIn: ${i + 1}/${foundersWithLinkedIn.length}`,
        current: i + 1,
        total: foundersWithLinkedIn.length,
        phase: 'linkedin',
      });
    }
  }
}

async function evaluateCompany(company) {
  const client = new Anthropic();

  const founderInfo = company.founders.length > 0
    ? company.founders.map(f => {
        let info = `${f.name} (${f.title}) - ${f.bio}`;
        if (f.linkedinProfile) info += `\n  LinkedIn: ${f.linkedinProfile}`;
        return info;
      }).join('\n')
    : 'No founder info available';

  const websiteSection = company.websiteContent
    ? `\nCOMPANY WEBSITE CONTENT:\n${company.websiteContent}`
    : '';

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
WEBSITE: ${company.websiteUrl || 'N/A'}${websiteSection}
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

function parseEvaluation(evalText) {
  const text = evalText || 'Error evaluating';
  const recMatch = text.match(/RECOMMENDATION:\s*(INVEST|LEAN INVEST|MORE DILIGENCE|LEAN PASS|PASS)/i);
  const evalMatch = text.match(/EVALUATION:\s*([\s\S]*)/i);
  return {
    recommendation: recMatch ? recMatch[1].toUpperCase() : 'UNKNOWN',
    explanation: evalMatch ? evalMatch[1].trim() : text,
  };
}

function toCSV(companies) {
  const escape = (field) => {
    const str = String(field || '').replace(/"/g, '""').replace(/\n/g, ' ');
    return `"${str}"`;
  };
  // Preserve newlines within cell (Google Sheets respects \n inside quoted CSV fields)
  const escapeMultiline = (field) => {
    const str = String(field || '').replace(/"/g, '""');
    return `"${str}"`;
  };

  const header = ['Company Name', 'YC URL', 'Founders', 'LinkedIn Profiles', 'Company Summary', 'Recommendation', 'Evaluation'];
  const rows = companies.map(c => {
    const founderNames = (c.founders || []).map(f => f.name).join('; ');
    const linkedins = (c.founders || []).map(f => f.linkedin).filter(Boolean).join('\n') || 'N/A';
    const summary = c.one_liner || (c.long_description || '').slice(0, 200);
    const { recommendation, explanation } = parseEvaluation(c.evaluation);
    const ycUrl = `https://www.ycombinator.com/companies/${c.slug}`;
    return [
      escape(c.name),
      escape(ycUrl),
      escape(founderNames),
      escapeMultiline(linkedins),
      escape(summary),
      escape(recommendation),
      escape(explanation),
    ].join(',');
  });

  return [header.map(h => `"${h}"`).join(','), ...rows].join('\n');
}

app.post('/api/scrape', async (req, res) => {
  const { url, test } = req.body;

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
    // Step 1: Parse batch name from URL
    const batchName = parseBatchFromUrl(url);
    if (!batchName) throw new Error('Could not parse batch from URL. Use format like ?batch=W24 or ?batch=Winter+2024');

    send({ type: 'status', message: `Fetching companies for batch: ${batchName}...` });

    // Step 2: Fetch companies from Algolia
    const result = await algoliaQuery(ALGOLIA_API_KEY, batchName);
    let companies = result.results[0].hits || [];

    if (companies.length === 0) {
      throw new Error(`No companies found for batch "${batchName}". Try a different batch code.`);
    }

    if (test) {
      companies = companies.slice(0, 20);
      send({ type: 'status', message: `Test mode: scraping 20 of ${result.results[0].nbHits} companies...` });
    } else {
      send({ type: 'status', message: `Found ${companies.length} companies. Scraping founder info...` });
    }

    // Step 4: Scrape founder info from individual pages
    const browser = await puppeteer.launch({
      headless: true,
      executablePath: CHROME_PATH,
      args: PUPPETEER_ARGS,
    });

    // Scrape founders in parallel batches of 20
    const founderBatchSize = 20;
    for (let i = 0; i < companies.length; i += founderBatchSize) {
      const batch = companies.slice(i, i + founderBatchSize);
      const founderResults = await Promise.all(
        batch.map(c => scrapeFounders(browser, c.slug))
      );
      batch.forEach((c, j) => {
        c.founders = founderResults[j].founders;
        c.websiteUrl = founderResults[j].websiteUrl;
      });
      send({
        type: 'progress',
        message: `Scraped founders: ${Math.min(i + founderBatchSize, companies.length)}/${companies.length}`,
        current: Math.min(i + founderBatchSize, companies.length),
        total: companies.length,
        phase: 'founders',
      });
    }

    // Step 4b: Scrape company websites for richer evaluation context
    send({ type: 'status', message: `Scraping ${companies.length} company websites...` });
    const websiteBatchSize = 20;
    for (let i = 0; i < companies.length; i += websiteBatchSize) {
      const batch = companies.slice(i, i + websiteBatchSize);
      const websiteContents = await Promise.all(
        batch.map(c => scrapeCompanyWebsite(browser, c.websiteUrl || c.website))
      );
      batch.forEach((c, j) => {
        c.websiteContent = websiteContents[j];
      });
      send({
        type: 'progress',
        message: `Scraped websites: ${Math.min(i + websiteBatchSize, companies.length)}/${companies.length}`,
        current: Math.min(i + websiteBatchSize, companies.length),
        total: companies.length,
        phase: 'websites',
      });
    }

    // Step 4c: Scrape LinkedIn profiles if credentials are configured
    if (LINKEDIN_EMAIL && LINKEDIN_PASSWORD) {
      send({ type: 'status', message: 'Logging into LinkedIn...' });
      const loggedIn = await loginToLinkedIn(browser);
      if (loggedIn) {
        const allFounders = companies.flatMap(c => c.founders || []);
        const foundersWithLI = allFounders.filter(f => f.linkedin);
        send({ type: 'status', message: `Scraping ${foundersWithLI.length} LinkedIn profiles...` });
        for (let i = 0; i < foundersWithLI.length; i++) {
          foundersWithLI[i].linkedinProfile = await scrapeLinkedInProfile(browser, foundersWithLI[i].linkedin);
          if ((i + 1) % 5 === 0 || i === foundersWithLI.length - 1) {
            send({
              type: 'progress',
              message: `Scraped LinkedIn: ${i + 1}/${foundersWithLI.length}`,
              current: i + 1,
              total: foundersWithLI.length,
              phase: 'linkedin',
            });
          }
        }
      } else {
        send({ type: 'status', message: 'LinkedIn login failed, skipping profile scraping...' });
      }
    }

    await browser.close();

    // Step 5: Evaluate companies with Claude
    send({ type: 'status', message: 'Evaluating companies against investment framework...' });

    const evalBatchSize = 20;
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

    // Step 5b: Save evaluations to unified store
    const db = loadCompaniesDB();
    for (const c of companies) {
      const { recommendation, explanation } = parseEvaluation(c.evaluation);
      db[`yc:${c.slug}`] = {
        source: 'yc',
        name: c.name,
        slug: c.slug,
        url: `https://www.ycombinator.com/companies/${c.slug}`,
        description: c.one_liner || (c.long_description || '').slice(0, 300),
        founders: (c.founders || []).map(f => ({ name: f.name, title: f.title, linkedin: f.linkedin })),
        websiteUrl: c.websiteUrl || c.website || '',
        recommendation,
        evaluation: explanation,
        batch: batchName,
        evaluatedAt: new Date().toISOString(),
      };
    }
    saveCompaniesDB(db);

    // Step 6: Generate CSV and save to file
    const csv = toCSV(companies);
    const date = new Date().toISOString().slice(0, 10);
    const safeBatch = batchName.replace(/\s+/g, '-');
    const filename = test ? `test-scrape-yc-${safeBatch}-${date}.csv` : `yc-${safeBatch}-${date}.csv`;
    fs.writeFileSync(path.join(RESULTS_DIR, filename), csv);
    console.log(`Saved results to results/${filename}`);
    send({ type: 'complete', csv, count: companies.length, filename });

  } catch (err) {
    send({ type: 'error', message: err.message });
  } finally {
    res.end();
  }
});

// --- SPC Scraping ---

async function scrapeSPCCompanies(browser, year, send) {
  const companies = [];
  const seenSlugs = new Set();
  const page = await browser.newPage();
  const yearStr = String(year);

  // The year filter only shows 10 results with no working pagination,
  // so we paginate through ALL companies and filter by year on each card.
  await page.goto('https://www.southparkcommons.com/companies', {
    waitUntil: 'networkidle2',
    timeout: 30000,
  });
  await page.waitForSelector('a[href^="/companies/"]', { timeout: 10000 }).catch(() => {});

  let pageNum = 1;
  while (true) {
    const pageCompanies = await page.evaluate((targetYear) => {
      const cards = document.querySelectorAll('a[href^="/companies/"]');
      const results = [];
      const seen = new Set();
      for (const card of cards) {
        const href = card.getAttribute('href');
        if (!href || href === '/companies' || href.includes('?')) continue;
        const slug = href.replace('/companies/', '');
        if (!slug || slug.includes('/') || seen.has(slug)) continue;
        seen.add(slug);

        // Card metadata is on the grandparent wrapper element
        const wrapper = card.parentElement && card.parentElement.parentElement;
        const wrapperText = wrapper ? wrapper.innerText.trim() : '';
        if (!wrapperText) continue;
        const lines = wrapperText.split('\n').map(l => l.trim()).filter(Boolean);

        // Filter by year — year appears as a standalone line like "2025"
        const yearLine = lines.find(l => /^20\d{2}$/.test(l));
        if (yearLine !== targetYear) continue;

        const name = lines[0] || slug;
        const description = lines.find(l => l.length > 30) || lines[1] || '';
        results.push({ slug, name, description });
      }
      return results;
    }, yearStr);

    for (const c of pageCompanies) {
      if (!seenSlugs.has(c.slug)) {
        seenSlugs.add(c.slug);
        companies.push(c);
      }
    }

    send({ type: 'status', message: `Scanning page ${pageNum}... found ${companies.length} companies for ${yearStr}` });

    // Find next pagination link
    pageNum++;
    const nextPageUrl = await page.evaluate((pNum) => {
      const links = document.querySelectorAll('a');
      for (const link of links) {
        const href = link.getAttribute('href') || '';
        const match = href.match(/([a-f0-9]{6,})_page=(\d+)/);
        if (match && parseInt(match[2]) === pNum) return link.href;
      }
      return null;
    }, pageNum);

    if (!nextPageUrl) break;

    await page.goto(nextPageUrl, { waitUntil: 'networkidle2', timeout: 30000 });
    await page.waitForSelector('a[href^="/companies/"]', { timeout: 10000 }).catch(() => {});
  }

  await page.close();
  send({ type: 'status', message: `Found ${companies.length} companies for ${yearStr}` });
  return companies;
}

async function scrapeSPCCompanyPage(browser, slug) {
  const page = await browser.newPage();
  try {
    await page.goto(`https://www.southparkcommons.com/companies/${slug}`, {
      waitUntil: 'networkidle2',
      timeout: 20000,
    });

    const data = await page.evaluate(() => {
      // Get the main description from paragraphs
      const paragraphs = [...document.querySelectorAll('p')];
      const description = paragraphs
        .map(p => p.innerText.trim())
        .filter(t => t.length > 40)
        .join(' ');

      // Get sector from filter-style links
      const allLinks = [...document.querySelectorAll('a')];
      const sector = allLinks.find(a => {
        const href = a.getAttribute('href') || '';
        return href.includes('sector=') || href.includes('industry=');
      });
      const sectorText = sector ? sector.innerText.trim() : '';

      // Extract founders from the structured Webflow CMS elements
      const founders = [];
      const founderCards = document.querySelectorAll('.company-founders');
      for (const card of founderCards) {
        const nameEl = card.querySelector('.text-block-3');
        const bioEl = card.querySelector('.text-block-4');
        const name = nameEl ? nameEl.innerText.trim() : '';
        const bio = bioEl ? bioEl.innerText.trim() : '';
        if (name) {
          founders.push({ name, title: '', bio, linkedin: '' });
        }
      }

      // Get LinkedIn links within the founders section
      const foundersSection = document.querySelector('.company-founders')?.closest('.section-title-block');
      if (foundersSection) {
        const linkedinLinks = [...foundersSection.querySelectorAll('a[href*="linkedin.com/in"]')];
        for (let i = 0; i < Math.min(founders.length, linkedinLinks.length); i++) {
          founders[i].linkedin = linkedinLinks[i].href;
        }
      }

      // Find the company website link (external, not SPC/LinkedIn/Twitter)
      const websiteLink = allLinks.find(a => {
        const href = a.href || '';
        return href.startsWith('http') &&
          !href.includes('southparkcommons.com') &&
          !href.includes('linkedin.com') &&
          !href.includes('twitter.com') &&
          !href.includes('x.com');
      });
      const websiteUrl = websiteLink ? websiteLink.href : '';

      return { description, sector: sectorText, founders, linkedinLinks: [], websiteUrl };
    });

    return data;
  } catch (err) {
    console.error(`Error scraping SPC company ${slug}:`, err.message);
    return { description: '', sector: '', founders: [], linkedinLinks: [], websiteUrl: '' };
  } finally {
    await page.close();
  }
}

async function scrapeCompanyWebsite(browser, url) {
  if (!url) return '';
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 15000 });
    const content = await page.evaluate(() => {
      // Grab visible text from key areas: headings, paragraphs, meta description
      const meta = document.querySelector('meta[name="description"]');
      const metaDesc = meta ? meta.getAttribute('content') || '' : '';
      const headings = [...document.querySelectorAll('h1, h2, h3')]
        .map(h => h.innerText.trim())
        .filter(Boolean)
        .slice(0, 10)
        .join('. ');
      const paragraphs = [...document.querySelectorAll('p')]
        .map(p => p.innerText.trim())
        .filter(t => t.length > 20)
        .slice(0, 10)
        .join(' ');
      const title = document.title || '';
      return [title, metaDesc, headings, paragraphs].filter(Boolean).join('\n').slice(0, 2000);
    });
    return content;
  } catch (err) {
    console.error(`Error scraping website ${url}:`, err.message);
    return '';
  } finally {
    await page.close();
  }
}

function evaluateSPCCompany(company) {
  const client = new Anthropic();

  const founderInfo = company.founders && company.founders.length > 0
    ? company.founders.map(f => {
        let info = `${f.name}${f.title ? ` (${f.title})` : ''} - ${f.bio || 'No bio'}`;
        if (f.linkedinProfile) info += `\n  LinkedIn: ${f.linkedinProfile}`;
        return info;
      }).join('\n')
    : 'No founder info available';

  const websiteSection = company.websiteContent
    ? `\nCOMPANY WEBSITE CONTENT:\n${company.websiteContent}`
    : '';

  const prompt = `You are an investment analyst for Mythos Ventures. Based on the investment framework and company info below, provide a brief investment evaluation.

KEY FRAMEWORK POINTS:
- Pre-seed/seed, $200K-$1M, <$20M post-money
- Priority: 1) Founder quality 2) Market opportunity 3) Post-AGI defensibility 4) Traction
- Seeks: deep tech, hardware, proprietary data moats, workflow lock-in, regulatory moats, network effects
- Avoids: pure software without moats, companies that can't survive advancing AI
- "Intelligence commoditizes, atoms don't"

COMPANY: ${company.name}
DESCRIPTION: ${company.description || ''}
WEBSITE: ${company.websiteUrl || 'N/A'}${websiteSection}
FOUNDERS:
${founderInfo}
SECTOR: ${company.sector || 'Unknown'}
SOURCE: South Park Commons

Respond in exactly this format (keep evaluation to 2-3 sentences):
RECOMMENDATION: [INVEST / LEAN INVEST / MORE DILIGENCE / LEAN PASS / PASS]
EVALUATION: [your 2-3 sentence evaluation]`;

  return client.messages.create({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 300,
    messages: [{ role: 'user', content: prompt }],
  }).then(r => r.content[0].text);
}

function toSPCCsv(companies) {
  const escape = (field) => {
    const str = String(field || '').replace(/"/g, '""').replace(/\n/g, ' ');
    return `"${str}"`;
  };
  const escapeMultiline = (field) => {
    const str = String(field || '').replace(/"/g, '""');
    return `"${str}"`;
  };

  const header = ['Company Name', 'SPC URL', 'Founders', 'LinkedIn Profiles', 'Company Summary', 'Recommendation', 'Evaluation'];
  const rows = companies.map(c => {
    const founderNames = (c.founders || []).map(f => f.name).join('; ');
    const linkedins = (c.founders || []).map(f => f.linkedin).filter(Boolean).join('\n') || 'N/A';
    const summary = c.description || '';
    const { recommendation, explanation } = parseEvaluation(c.evaluation);
    const spcUrl = `https://www.southparkcommons.com/companies/${c.slug}`;
    return [
      escape(c.name),
      escape(spcUrl),
      escape(founderNames),
      escapeMultiline(linkedins),
      escape(summary),
      escape(recommendation),
      escape(explanation),
    ].join(',');
  });

  return [header.map(h => `"${h}"`).join(','), ...rows].join('\n');
}

app.post('/api/scrape-spc', async (req, res) => {
  const { year, test } = req.body;

  if (!year || !/^\d{4}$/.test(String(year))) {
    return res.status(400).json({ error: 'Please provide a valid year (e.g. 2024)' });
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
    // Step 1: Launch browser and scrape company list
    send({ type: 'status', message: `Scraping SPC companies for ${year}...` });
    const browser = await puppeteer.launch({
      headless: true,
      executablePath: CHROME_PATH,
      args: PUPPETEER_ARGS,
    });

    let companies = await scrapeSPCCompanies(browser, year, send);

    if (companies.length === 0) {
      await browser.close();
      throw new Error(`No SPC companies found for year ${year}.`);
    }

    const totalFound = companies.length;
    if (test) {
      companies = companies.slice(0, 5);
      send({ type: 'status', message: `Test mode: processing 5 of ${totalFound} companies...` });
    } else {
      send({ type: 'status', message: `Found ${companies.length} companies. Scraping details...` });
    }

    // Step 2: Load evaluation cache
    const db = loadCompaniesDB();
    const newCompanies = [];
    const cachedCompanies = [];

    for (const c of companies) {
      const dbEntry = db[`spc:${c.slug}`];
      if (dbEntry) {
        cachedCompanies.push({ ...c, ...dbEntry });
      } else {
        newCompanies.push(c);
      }
    }

    if (cachedCompanies.length > 0) {
      send({ type: 'status', message: `${cachedCompanies.length} already evaluated, ${newCompanies.length} new companies to process...` });
    }

    // Step 3: Scrape individual pages for new companies
    const scrapeBatchSize = 20;
    for (let i = 0; i < newCompanies.length; i += scrapeBatchSize) {
      const batch = newCompanies.slice(i, i + scrapeBatchSize);
      const details = await Promise.all(
        batch.map(c => scrapeSPCCompanyPage(browser, c.slug))
      );
      batch.forEach((c, j) => {
        c.founders = details[j].founders;
        c.description = details[j].description || c.description;
        c.sector = details[j].sector;
        c.linkedinLinks = details[j].linkedinLinks;
        c.websiteUrl = details[j].websiteUrl;
      });
      send({
        type: 'progress',
        message: `Scraped SPC pages: ${Math.min(i + scrapeBatchSize, newCompanies.length)}/${newCompanies.length}`,
        current: Math.min(i + scrapeBatchSize, newCompanies.length),
        total: newCompanies.length,
        phase: 'founders',
      });
    }

    // Step 3b: Scrape company websites for richer context
    send({ type: 'status', message: `Scraping ${newCompanies.length} company websites...` });
    const websiteBatchSize = 20;
    for (let i = 0; i < newCompanies.length; i += websiteBatchSize) {
      const batch = newCompanies.slice(i, i + websiteBatchSize);
      const websiteContents = await Promise.all(
        batch.map(c => scrapeCompanyWebsite(browser, c.websiteUrl))
      );
      batch.forEach((c, j) => {
        c.websiteContent = websiteContents[j];
      });
      send({
        type: 'progress',
        message: `Scraped websites: ${Math.min(i + websiteBatchSize, newCompanies.length)}/${newCompanies.length}`,
        current: Math.min(i + websiteBatchSize, newCompanies.length),
        total: newCompanies.length,
        phase: 'websites',
      });
    }

    // Step 3c: Scrape LinkedIn profiles if credentials are configured
    if (LINKEDIN_EMAIL && LINKEDIN_PASSWORD && newCompanies.length > 0) {
      send({ type: 'status', message: 'Logging into LinkedIn...' });
      const loggedIn = await loginToLinkedIn(browser);
      if (loggedIn) {
        const allFounders = newCompanies.flatMap(c => c.founders || []);
        const foundersWithLI = allFounders.filter(f => f.linkedin);
        send({ type: 'status', message: `Scraping ${foundersWithLI.length} LinkedIn profiles...` });
        for (let i = 0; i < foundersWithLI.length; i++) {
          foundersWithLI[i].linkedinProfile = await scrapeLinkedInProfile(browser, foundersWithLI[i].linkedin);
          if ((i + 1) % 5 === 0 || i === foundersWithLI.length - 1) {
            send({
              type: 'progress',
              message: `Scraped LinkedIn: ${i + 1}/${foundersWithLI.length}`,
              current: i + 1,
              total: foundersWithLI.length,
              phase: 'linkedin',
            });
          }
        }
      } else {
        send({ type: 'status', message: 'LinkedIn login failed, skipping profile scraping...' });
      }
    }

    await browser.close();

    // Step 4: Evaluate new companies with Claude
    if (newCompanies.length > 0) {
      send({ type: 'status', message: `Evaluating ${newCompanies.length} new companies...` });
      const evalBatchSize = 20;
      for (let i = 0; i < newCompanies.length; i += evalBatchSize) {
        const batch = newCompanies.slice(i, i + evalBatchSize);
        const evals = await Promise.all(
          batch.map(c => evaluateSPCCompany(c).catch(e => `Error: ${e.message}`))
        );
        batch.forEach((c, j) => {
          c.evaluation = evals[j];
          const { recommendation, explanation } = parseEvaluation(c.evaluation);
          // Cache the evaluation
          db[`spc:${c.slug}`] = {
            source: 'spc',
            name: c.name,
            slug: c.slug,
            url: `https://www.southparkcommons.com/companies/${c.slug}`,
            description: c.description,
            founders: (c.founders || []).map(f => ({ name: f.name, title: f.title || '', linkedin: f.linkedin || '' })),
            websiteUrl: c.websiteUrl || '',
            recommendation,
            evaluation: explanation,
            spcYear: String(year),
            evaluatedAt: new Date().toISOString(),
          };
        });
        saveCompaniesDB(db);
        send({
          type: 'progress',
          message: `Evaluated: ${Math.min(i + evalBatchSize, newCompanies.length)}/${newCompanies.length}`,
          current: Math.min(i + evalBatchSize, newCompanies.length),
          total: newCompanies.length,
          phase: 'evaluation',
        });
      }
    }

    // Step 5: Combine cached + new, generate CSV
    const allCompanies = [...cachedCompanies, ...newCompanies];
    const csv = toSPCCsv(allCompanies);
    const date = new Date().toISOString().slice(0, 10);
    const filename = test ? `test-scrape-spc-${year}-${date}.csv` : `spc-${year}-${date}.csv`;
    fs.writeFileSync(path.join(RESULTS_DIR, filename), csv);
    console.log(`Saved SPC results to results/${filename}`);
    send({ type: 'complete', csv, count: allCompanies.length, filename });

  } catch (err) {
    send({ type: 'error', message: err.message });
  } finally {
    res.end();
  }
});

// List saved results
app.get('/api/results', (req, res) => {
  const files = fs.readdirSync(RESULTS_DIR)
    .filter(f => f.endsWith('.csv'))
    .map(f => {
      const stat = fs.statSync(path.join(RESULTS_DIR, f));
      return { filename: f, size: stat.size, created: stat.mtime.toISOString() };
    })
    .sort((a, b) => new Date(b.created) - new Date(a.created));
  res.json(files);
});

// Download a result file
app.get('/api/results/:filename', (req, res) => {
  const filepath = path.join(RESULTS_DIR, req.params.filename);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'Not found' });
  res.download(filepath);
});

// Delete a result file
app.delete('/api/results/:filename', (req, res) => {
  const filepath = path.join(RESULTS_DIR, req.params.filename);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'Not found' });
  fs.unlinkSync(filepath);
  res.json({ ok: true });
});

// List all evaluated companies (with optional filters)
app.get('/api/companies', (req, res) => {
  const db = loadCompaniesDB();
  let companies = Object.entries(db).map(([key, entry]) => ({ id: key, ...entry }));

  const { source, recommendation } = req.query;
  if (source) {
    companies = companies.filter(c => c.source === source);
  }
  if (recommendation) {
    companies = companies.filter(c => c.recommendation === recommendation);
  }

  companies.sort((a, b) => new Date(b.evaluatedAt) - new Date(a.evaluatedAt));
  res.json(companies);
});

// Delete a single evaluated company
app.delete('/api/companies/:id', (req, res) => {
  const db = loadCompaniesDB();
  const id = req.params.id;
  if (!db[id]) return res.status(404).json({ error: 'Not found' });
  delete db[id];
  saveCompaniesDB(db);
  res.json({ ok: true });
});

// Clear evaluated companies — all, by source, or by source+group
app.delete('/api/companies', (req, res) => {
  const { source, batch, spcYear } = req.query;
  if (!source && !batch && !spcYear) {
    saveCompaniesDB({});
    return res.json({ ok: true });
  }
  const db = loadCompaniesDB();
  const filtered = {};
  for (const [key, entry] of Object.entries(db)) {
    let keep = true;
    if (source && entry.source !== source) { /* different source, keep */ }
    else if (source && entry.source === source) {
      keep = false;
      if (batch && entry.batch !== batch) keep = true;
      if (spcYear && entry.spcYear !== spcYear) keep = true;
    }
    if (keep) filtered[key] = entry;
  }
  saveCompaniesDB(filtered);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`YC Scraper running at http://localhost:${PORT}`);
});
