// Every new lead starts as "New" (Hot / Warm / Cold is set at the first communication), and migration 0012
// turns "Not Interested" leads into lost leads ("Lost Lead") that keep their reason.
import { describe, it, expect } from 'vitest';
import { setup, USERS } from '../helpers/app';

describe('lead categories', () => {
  it('creates every new lead as New, whatever category is sent', async () => {
    const t = await setup();
    const tok = await t.login(USERS.hassan);
    const r = await t.call('POST', '/api/v1/leads', {
      token: tok,
      body: {
        student: 'Cat Kid',
        parent: 'Cat Parent',
        phone: '+971 50 444 2001',
        branch: 'KRM',
        prog: 'SPA',
        src: 'Website',
        cat: 'Hot',
      },
    });
    expect(r.status, r.text).toBe(201);
    expect(r.body.lead.cat).toBe('New');
  });

  it('replaces Not Interested with Lost Lead and adds routing weights', async () => {
    const t = await setup();
    const left = await t.sql<any>(
      "SELECT COUNT(*) AS n FROM docs WHERE type='lead' AND json_extract(data,'$.cat')='Not Interested'",
    );
    expect(left[0].n).toBe(0);
    const lost = await t.sql<any>(
      "SELECT status, data FROM docs WHERE type='lead' AND json_extract(data,'$.cat')='Lost Lead'",
    );
    for (const row of lost) {
      const l = JSON.parse(row.data);
      if (l.status === 'Lost') expect(l.lostReason).toBeTruthy();
      expect(row.status).toBe(l.status);
    }
    const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data);
    expect(cfg.routing.weights.New).toBe(2);
    expect(cfg.routing.weights['Lost Lead']).toBe(0);
  });
});
