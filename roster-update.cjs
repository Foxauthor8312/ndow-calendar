/*
==============================================================================
 NDOW Volunteer Portal
------------------------------------------------------------------------------
 Module      : roster-update.cjs
 Description : Event roster update controller.
------------------------------------------------------------------------------
 Purpose:

    Synchronizes NDOW event rosters into the operational database.

 Responsibilities:

    • Login to NDOW
    • Synchronize events table
    • Build roster processing queue
    • Scrape student rosters
    • Save roster cache

 Module Ver. : 1.1.0
 Build       : 2026.07.04.003

 Developer   : Barry Mattison
==============================================================================
*/

'use strict';

const fs = require('fs');
const path = require('path');

const createSession =
    require('./ndow-session.cjs');

const scrapeRoster =
    require('./ndow-scraper/roster-scraper.cjs');

const saveRoster =
    require('./ndow-scraper/roster-repository.cjs');

const EVENTS_FILE =
    path.join(
        __dirname,
        'events.json'
    );

const ROSTER_LOOKBACK_DAYS = 7;

// Read the public-facing event registration summary. NDOW displays
// "X of Y seats remaining"; registered = capacity - remaining.
async function scrapeRegistrationSummary(page, eventId) {
    const url = `https://nevada.events.licensing.app/dashboard/em/assigned_events/${eventId}`;

    await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
    });
    await page.waitForSelector('body');

    const bodyText = await page.evaluate(() => document.body.innerText || '');
    const match = bodyText.match(/(\d+)\s+of\s+(\d+)\s+seats?\s+remaining/i);

    if (!match) {
        console.warn(`Registration summary not found for event ${eventId}; keeping existing count.`);
        return null;
    }

    const remaining = Number(match[1]);
    const capacity = Number(match[2]);
    if (!Number.isFinite(remaining) || !Number.isFinite(capacity) || remaining > capacity) {
        return null;
    }

    return {
        registered: capacity - remaining,
        capacity,
        remaining
    };
}

(async function () {

    //----------------------------------------------------------------------
    // Create authenticated session
    //----------------------------------------------------------------------

    const {
        browser,
        page,
        supabase
    } =
        await createSession();

    //----------------------------------------------------------------------
    // Load events.json
    //----------------------------------------------------------------------

    console.log('');
    console.log('Loading events.json...');

    const raw =
        fs.readFileSync(
            EVENTS_FILE,
            'utf8'
        );

    const data =
        JSON.parse(raw);

    const events =
        data.events || [];

    //----------------------------------------------------------------------
    // Roster updates use existing event records and NDOW event numbers.
    // Do not run event/address matching here; it is unrelated to roster
    // retrieval and belongs to the separate event synchronization process.
    //----------------------------------------------------------------------

    console.log(`Events Loaded : ${events.length}`);
    console.log('Address matching skipped; roster lookup uses NDOW event numbers.');
    console.log('');

    //----------------------------------------------------------------------
    // Build processing queue
    //----------------------------------------------------------------------

    const earliest =
        new Date();

    earliest.setHours(
        0,
        0,
        0,
        0
    );

    earliest.setDate(
        earliest.getDate() -
        ROSTER_LOOKBACK_DAYS
    );

    console.log(
        'Loading events from database...'
    );

    const {
        data: queue,
        error: queueError
    } =
        await supabase
            .from('events')
            .select('*')
            .gte(
                'event_date',
                earliest
                    .toISOString()
                    .slice(0, 10)
            )
            .order(
                'event_date',
                {
                    ascending: true
                }
            );

    if (queueError) {

        throw queueError;

    }

    // NDOW only permits the signed-in account to view an event roster
    // when that account is assigned as an instructor. Use the already-published
    // instructor assignments in events.json to filter the queue before making
    // any NDOW page requests.
    const accountEmail = String(process.env.NDOW_EMAIL || '').trim().toLowerCase();
    if (!accountEmail) {
        throw new Error('NDOW_EMAIL is required to identify events assigned to this account.');
    }

    const authorizedEventIds = new Set(
        events
            .filter(item => Array.isArray(item.instructors) &&
                item.instructors.some(instructor =>
                    String(instructor.email || '').trim().toLowerCase() === accountEmail
                ))
            .map(item => String(item.id))
    );

    const authorizedQueue = queue.filter(event =>
        authorizedEventIds.has(String(event.event_id))
    );

    console.log(
        `Events In Date Range : ${queue.length}`
    );
    console.log(
        `Events Assigned To Signed-In Instructor : ${authorizedQueue.length}`
    );
    console.log(
        `Events Skipped Before NDOW Scrape : ${queue.length - authorizedQueue.length}`
    );

    console.log('');

    //----------------------------------------------------------------------
    // Process only events where this NDOW account is listed as an instructor
    //----------------------------------------------------------------------

    let processed = 0;
    let failed = 0;

    for (const event of authorizedQueue) {

        try {

            console.log(
                '--------------------------------------------------'
            );

            console.log(
                `${event.event_id} - ${event.title}`
            );

            console.log(
                '--------------------------------------------------'
            );

            const registrationSummary =
                await scrapeRegistrationSummary(
                    page,
                    event.event_id
                );

            if (registrationSummary) {
                const { error: summaryError } = await supabase
                    .from('events')
                    .update({
                        registered_count: registrationSummary.registered,
                        capacity: registrationSummary.capacity
                    })
                    .eq('event_id', event.event_id);

                if (summaryError) throw summaryError;

                console.log(
                    `Registration: ${registrationSummary.registered} registered / ${registrationSummary.capacity} seats (${registrationSummary.remaining} remaining)`
                );
            }

            const students =
                await scrapeRoster(
                    page,
                    event.event_id
                );

            console.table(
                students
            );

            await saveRoster(
                supabase,
                event,
                students
            );

            processed++;

        }

        catch (error) {

            failed++;

            console.error('');
            console.error(
                `FAILED EVENT ${event.event_id}`
            );
            console.error(
                event.title
            );
            console.error(error);
            console.error('');

        }

    }

    //----------------------------------------------------------------------
    // Cleanup
    //----------------------------------------------------------------------

    await browser.close();

    console.log('');
    console.log('----------------------------------------');
    console.log('Roster Synchronization Complete');
    console.log('----------------------------------------');
    console.log(
        `Processed : ${processed}`
    );
    console.log(
        `Failed    : ${failed}`
    );
    console.log('----------------------------------------');
    console.log('');

})().catch(error => {

    console.error('');
    console.error(error);
    console.error('');

    process.exit(1);

});
