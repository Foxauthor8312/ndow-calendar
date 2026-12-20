const fs = require('fs');
const puppeteer = require('puppeteer');

const EVENTS_PATH = 'events.json';
const BASE_URL = 'https://nevada.events.licensing.app';
const CUTOFF_DAYS = 7;

function validRoster(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return false;
  if (rows.some(row => !String(row.name || '').trim() || !String(row.customerId || '').trim())) return false;
  return true;
}

(async () => {
  if (!process.env.NDOW_EMAIL || !process.env.NDOW_PASSWORD) {
    throw new Error('NDOW_EMAIL and NDOW_PASSWORD are required.');
  }

  const feed = JSON.parse(fs.readFileSync(EVENTS_PATH, 'utf8'));
  if (!Array.isArray(feed.events) || feed.events.length === 0) {
    throw new Error('events.json has no events array. No files were changed.');
  }

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - CUTOFF_DAYS);
  cutoff.setHours(0, 0, 0, 0);

  const targets = feed.events.filter(event => {
    if (!event.id || !event.url) return false;
    const parsed = new Date(event.date);
    return !event.date || Number.isNaN(parsed.getTime()) || parsed >= cutoff;
  });

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  let updated = 0;
  let skipped = 0;
  let processed = 0;
  const progressId = process.env.INSTRUCTOR_PROGRESS_ID || '';
  const progressUrl = 'https://ndow-calendar-server.onrender.com/api/instructor-assignment-update-progress';
  async function reportProgress() {
    const payload = {
      progressId, total: targets.length, processed, updated, skipped,
      percent: targets.length ? Math.round(processed / targets.length * 100) : 100,
      status: 'running'
    };
    console.log('INSTRUCTOR_PROGRESS ' + JSON.stringify(payload));
    if (!progressId || !process.env.PROGRESS_TOKEN) return;
    try {
      await fetch(progressUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-progress-token': process.env.PROGRESS_TOKEN },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000)
      });
    } catch (error) {
      console.warn('Progress report could not reach calendar server:', error.message);
    }
  }
  await reportProgress();

  try {
    const page = await browser.newPage();
    page.setDefaultNavigationTimeout(60000);
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (['image', 'font', 'stylesheet', 'media'].includes(request.resourceType())) {
        request.abort();
      } else {
        request.continue();
      }
    });

    await page.goto(BASE_URL + '/dashboard/em/assigned_programs_events', {
      waitUntil: 'domcontentloaded'
    });

    if (await page.$('input[type="password"]')) {
      const emailInput = await page.$('input[type="email"], input[name="email"], input[autocomplete="username"]');
      const passwordInput = await page.$('input[type="password"]');
      if (!emailInput || !passwordInput) {
        throw new Error('NDOW login form fields were not found.');
      }

      await emailInput.type(process.env.NDOW_EMAIL);
      await passwordInput.type(process.env.NDOW_PASSWORD);

      // NDOW's login page does not always render a button[type="submit"].
      // Submit the actual form instead of relying on a specific button markup.
      const submitted = await page.evaluate(() => {
        const form = document.querySelector('form');
        if (!form) return false;
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else {
          form.submit();
        }
        return true;
      });

      if (!submitted) {
        await passwordInput.press('Enter');
      }

      await page.waitForFunction(
        () => !document.querySelector('input[type="password"]'),
        { timeout: 60000 }
      ).catch(async () => {
        const pageText = await page.evaluate(() => document.body?.innerText || '');
        throw new Error('NDOW login did not complete. ' + pageText.slice(0, 300));
      });
    }

    for (const event of targets) {
      try {
        const instructorUrl = event.instructorUrl ||
        String(event.url).replace(/\/$/, '') + '/event_instructors';

        const response = await page.goto(instructorUrl, { waitUntil: 'domcontentloaded' });

        // NDOW only exposes an event's instructor roster to accounts assigned
        // to that event. Treat explicit access-denied responses as a normal skip.
        const accessDenied = await page.evaluate(() => {
          const text = (document.body?.innerText || '').toLowerCase();
          return /access denied|not authorized|unauthorized|forbidden|you do not have permission|not permitted to view/.test(text);
        }).catch(() => false);

        const requestedPath = new URL(instructorUrl).pathname.replace(/\/$/, '');
        const landedPath = new URL(page.url()).pathname.replace(/\/$/, '');
        const redirectedAway = landedPath !== requestedPath;

        if ([401, 403].includes(response?.status()) || accessDenied || redirectedAway) {
          skipped++;
          console.log('SKIPPED INSTRUCTOR ROSTER: current NDOW account cannot access event roster', event.id);
          continue;
        }

        // If NDOW does not expose the instructor form for this event,
        // the signed-in account is not permitted to view its roster (or NDOW
        // did not serve the page). Do not wait through a long scrape timeout.
        const rosterFormAvailable = await page.waitForFunction(() => {
          const node = document.querySelector(
            '[data-react-class="instructors/SearchInstructorsForm"]'
          );
          const raw = node?.getAttribute('data-react-props');
          if (!raw || raw.trim().length < 3) return false;
          try {
            const props = JSON.parse(raw.replace(/&quot;/g, '"'));
            return Array.isArray(props.instructors) && props.instructors.length > 0;
          } catch {
            return false;
          }
        }, { timeout: 2500 }).then(() => true).catch(() => false);

        if (!rosterFormAvailable) {
          skipped++;
          console.log('SKIPPED NDOW ACCESS: instructor roster was not exposed for event', event.id);
          continue;
        }

        const roster = await page.evaluate(() => {
          const node = document.querySelector(
            '[data-react-class="instructors/SearchInstructorsForm"]'
          );
          if (!node) return [];
          const raw = node.getAttribute('data-react-props') || '';
          const props = JSON.parse(raw.replace(/&quot;/g, '"'));
          return (props.instructors || []).map(item => ({
            name: [item.customer?.first_name, item.customer?.last_name]
              .filter(Boolean).join(' ').trim(),
            role: item.is_primary ? 'PRIMARY' : 'ASSISTANT',
            email: item.customer?.email_address || '',
            customerId: String(item.customer_id || '')
          }));
        });

        if (!validRoster(roster)) {
          skipped++;
          console.warn('PRESERVED EXISTING ROSTER: incomplete or invalid NDOW data', event.id);
          continue;
        }

        event.instructors = roster;
        updated++;
        console.log('UPDATED INSTRUCTOR ROSTER', event.id, 'count:', roster.length);
      } catch (error) {
        skipped++;
        console.warn('PRESERVED EXISTING ROSTER: scrape failed', event.id, error.message);
      } finally {
        processed++;
        await reportProgress();
      }
    }

    await reportProgress();
    if (progressId && process.env.PROGRESS_TOKEN) {
      try {
        await fetch(progressUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-progress-token': process.env.PROGRESS_TOKEN },
          body: JSON.stringify({ progressId, total: targets.length, processed, updated, skipped, percent: 100, status: 'scraped' })
        });
      } catch {}
    }

    if (updated === 0) {
      throw new Error('No valid instructor rosters were retrieved. events.json was not changed.');
    }

    feed.lastUpdated = new Date().toISOString();
    fs.writeFileSync(EVENTS_PATH, JSON.stringify(feed, null, 2) + '\n');
    console.log(JSON.stringify({
      eventsChecked: targets.length,
      rostersUpdated: updated,
      rostersPreserved: skipped
    }, null, 2));
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error('INSTRUCTOR ASSIGNMENT UPDATE FAILED:', error);
  process.exit(1);
});
