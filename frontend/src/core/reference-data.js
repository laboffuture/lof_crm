/* Fixed reference lists: roles, lead categories and stages, programmes, campaigns. */
/* ====== reference data ====== */
const ROLES = [
  'Counsellor',
  'Centre Administrator',
  'Admissions Head',
  'Reception',
  'Management',
  'System Administrator',
  'Accounts',
  'B2B Sales Head',
  'B2B Sales Executive',
];
// Every new lead starts as "New"; after the first communication staff set Hot / Warm / Cold, so "New" shows
// exactly which leads have not been spoken to yet. "Lost Lead" replaces "Not Interested" (old records keep it).
const CATS = ['New', 'Hot', 'Warm', 'Cold', 'Lost Lead', 'No Response', 'Enrolled'];
// Set by the server once the student is enrolled and paid; never chosen by hand
const ENROLLED_CAT = 'Enrolled';
const TEMP_CATS = ['Hot', 'Warm', 'Cold'];
const LOST_CAT = 'Lost Lead';
const LSTAGES = ['New Lead', 'Contacted', 'Qualified', 'Opportunity'];
const catKind = (c) =>
  ({
    New: 'ok',
    Hot: 'crit',
    Warm: 'warn',
    Cold: 'info',
    'Lost Lead': '',
    'Not Interested': '',
    'No Response': 'warn',
    Enrolled: 'ok',
  })[c] || '';
const PROG = [
  ['ROB', 'Robotics', 'STEM', 2400, 'Level 1 Robotics Foundations', 'Level 2 Autonomous Robots'],
  ['AI', 'Artificial Intelligence', 'STEM', 2600, 'AI Explorers', 'Machine Learning Studio'],
  ['COD', 'Coding', 'STEM', 2000, 'Python Starters', 'App & Game Builders'],
  ['SPA', 'Space & Astronomy', 'Space Science', 2200, 'Cosmos Explorers', 'Mission Control & Rockets'],
  ['AER', 'Aeromodelling', 'Aerospace', 2100, 'Flight Basics', 'RC Aircraft Build'],
  ['ELE', 'Electronics', 'STEM', 1900, 'Circuit Basics', 'Embedded Systems'],
  ['IOT', 'IoT', 'STEM', 2300, 'Connected Things', 'Smart Home Lab'],
  ['3DP', '3D Designing & Printing', 'Design', 2000, '3D Design Basics', 'Print & Prototype'],
];
// Phone-call consent: blocked only when withdrawn (leads from before it existed have none recorded) and the rule is on
const callBlocked = (l) => ((S.cfg && S.cfg.consentReq) || {}).ph !== false && l && l.ph === false;
const phConsent = (l) => (l.ph === false ? 'Not granted' : l.ph ? 'Granted' : 'Not recorded');
window.callBlocked = callBlocked;
const PNAME = (id) => (id ? (S.programs.find((p) => p.id === id) || { name: id }).name : '—');
const SRC_LIST = ['Website', 'Facebook', 'Instagram', 'WhatsApp', 'Walk-in', 'Telephony', 'Referral'];
// Leads created in person need no first-call SLA ('Manual' is the old name of 'Walk-in').
const SLA_EXEMPT_SRC = ['Walk-in', 'Manual'];
// Automatic messages per lead source (same rule as autoForSource in src/domain/core.ts). skipSrc = sources switched off;
// an enrolment made without a lead counts as Walk-in.
const autoForSource = (t, src) => {
  const name = !src || src === 'Manual' ? 'Walk-in' : src;
  return !!(t && t.auto) && !(t.skipSrc || []).includes(name);
};
const SRC_EVENTS = ['New lead', 'Enrolment completed'];
const REF_BY = ['Staff', 'Parent'];
const CAMPS = [
  'Website Organic',
  'Meta Lead Form – AI Coding',
  'Autumn STEM Open Day',
  'Space Camp Early Bird',
  'Walk-in / Referral',
  'Robotics Fun Weekend',
];
