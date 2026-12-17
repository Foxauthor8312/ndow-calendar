/*
==============================================================================
 NDOW Volunteer Portal
------------------------------------------------------------------------------
 Module      : event-repository.cjs
 Description : Event catalog repository.
------------------------------------------------------------------------------
 Purpose:

    Synchronizes events.json with the operational events table.

 Responsibilities

    • Insert new events
    • Update existing events
    • Preserve operational fields
    • Link events to master addresses table

 Module Ver. : 1.1.0
 Build       : 2026.07.26.001

 Developer   : Barry Mattison
==============================================================================
*/

'use strict';

module.exports = async function syncEvents(
    supabase,
    events
) {

    console.log('');
    console.log('Synchronizing events table...');

    let updated = 0;
    let addressLookups = 0;
    let addressLookupsSkipped = 0;
    const addressLookupCache = new Map();

    for (const event of events) {

        // --------------------------------------------------
        // Locate matching address record
        // --------------------------------------------------

        // Load the existing operational link before attempting a fresh
        // venue-name match. A failed lookup must never erase a verified link.
        const {
            data: existingEvent,
            error: existingEventError
        } = await supabase
            .from('events')
            .select(
                'address_id,location,registered_count,roster_student_count,roster_hash,roster_last_checked,roster_last_updated'
            )
            .eq('event_id', event.id)
            .maybeSingle();

        if (existingEventError) {
            throw existingEventError;
        }

        let addressId = existingEvent?.address_id ?? null;

        const normalizeLocation = value =>
            String(value || '')
                .trim()
                .replace(/\\s+/g, ' ')
                .toLowerCase();

        const incomingLocation = normalizeLocation(event.location);
        const storedLocation = normalizeLocation(existingEvent?.location);

        // A verified address link does not need to be looked up again when
        // the event's location has not changed.
        const locationUnchanged =
            Boolean(addressId) &&
            incomingLocation &&
            incomingLocation === storedLocation;

        if (locationUnchanged) {
            addressLookupsSkipped++;
        } else if (event.location) {
            // Cache both successful and unsuccessful matches so repeated
            // venue names are queried only once during this synchronization.
            const cacheKey = incomingLocation;
            let cachedAddressId;

            if (addressLookupCache.has(cacheKey)) {
                cachedAddressId = addressLookupCache.get(cacheKey);
            } else {
                addressLookups++;
                const { data: address, error: addressError } =
                    await supabase
                        .from('addresses')
                        .select('id')
                        .ilike(
                            'location_name',
                            event.location.trim()
                        )
                        .maybeSingle();

                if (addressError) throw addressError;

                cachedAddressId = address?.id ?? null;
                addressLookupCache.set(cacheKey, cachedAddressId);
            }

            if (cachedAddressId !== null) {
                addressId = cachedAddressId;
            } else {
                console.warn(
                    existingEvent?.address_id
                        ? `Address lookup missed for "${event.location}"; preserving existing address_id ${existingEvent.address_id}.`
                        : `Address not found for "${event.location}"; event remains unlinked.`
                );
            }
        }

        // Preserve existing operational fields; see lookup above.

        const row = {

            event_id:
                event.id,

            title:
                event.title || '',

            program:
                event.program || '',

            category:
                event.category || '',

            status:
                event.status || '',

            event_date:
                event.date || null,

            start_time:
                event.time || '',

            end_time:
                event.time || '',

            location:
                event.location || '',

            address_id:
                addressId,

            description:
                event.description || '',

            capacity:
                null,

            // Keep the last known roster values until the scheduled
            // roster sync refreshes them. New events remain uncounted.
            registered_count:
                existingEvent?.registered_count ?? null,

            roster_student_count:
                existingEvent?.roster_student_count ?? null,

            roster_hash:
                existingEvent?.roster_hash ?? null,

            roster_last_checked:
                existingEvent?.roster_last_checked ?? null,

            roster_last_updated:
                existingEvent?.roster_last_updated ?? null,

            waitlist_enabled:
                false,

            url:
                event.url || '',

            instructor_url:
                event.instructorUrl || '',

            last_scraped:
                new Date(),

            updated_at:
                new Date()

        };

        const { error } =
            await supabase
                .from('events')
                .upsert(
                    row,
                    {
                        onConflict:
                            'event_id'
                    }
                );

        if (error) {

            throw error;

        }

        updated++;

    }

    console.log(
        `Events synchronized: ${updated}`
    );
    console.log(
        `Address lookups: ${addressLookups}; skipped because existing link/location were unchanged: ${addressLookupsSkipped}; unique locations cached: ${addressLookupCache.size}`
    );

};
