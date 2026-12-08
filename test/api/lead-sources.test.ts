// Migration 0011: lead source "Manual" is now "Walk-in", "Telephony" and "Referral" exist, and the old
// "Referral source name" custom field is gone (a referral is recorded on the lead as refBy / refName).
import { describe, it, expect } from 'vitest';
import { setup } from '../helpers/app';

describe('lead sources', () => {
  it('renames Manual to Walk-in and adds Telephony and Referral', async () => {
    const t = await setup();
    const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data);
    const names = cfg.sources.map((s: any) => s.n);
    expect(names).toEqual(expect.arrayContaining(['Walk-in', 'Telephony', 'Referral']));
    expect(names).not.toContain('Manual');
    expect(new Set(names).size).toBe(names.length);
    expect(cfg.sources.filter((s: any) => ['Telephony', 'Referral'].includes(s.n)).every((s: any) => s.en)).toBe(true);
    expect(cfg.camps.some((c: any) => c.src === 'Manual')).toBe(false);
    expect(cfg.fields.some((f: any) => f.n === 'Referral source name')).toBe(false);
    const manual = await t.sql<any>(
      "SELECT COUNT(*) AS n FROM docs WHERE type='lead' AND json_extract(data,'$.src')='Manual'",
    );
    expect(manual[0].n).toBe(0);
  });
});
