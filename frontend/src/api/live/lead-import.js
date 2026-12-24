// ---------------- Bulk lead import (Leads → Import leads)
// Excel (.xlsx) or CSV, one lead per row. The file is read here (no library: .xlsx is a zip of XML), every row is
// checked on the server first, and only then created – with the normal routing, duplicate check and first-call task.
var IMP_COLS = [
  // first column, mandatory: when the enquiry came in, e.g. 20/11/2026 19:09:12
  [
    'enq',
    'Received on *',
    ['receivedon', 'received', 'receiveddate', 'receivedat', 'receiveddatetime', 'enquirydate', 'enquiredon', 'datetime'],
  ],
  ['student', 'Student name *', ['studentname', 'student', 'childname', 'child', 'name', 'studentfullname']],
  [
    'parent',
    'Parent name *',
    [
      'parentname',
      'parent',
      'guardianname',
      'guardian',
      'fathername',
      'mothername',
      'parentguardian',
      'parentguardianname',
    ],
  ],
  [
    'phone',
    'Mobile *',
    [
      'mobile',
      'phone',
      'mobilenumber',
      'phonenumber',
      'contact',
      'contactnumber',
      'parentmobile',
      'mobileno',
      'phoneno',
      'whatsappnumber',
      'parentphone',
    ],
  ],
  ['email', 'E-mail', ['email', 'emailaddress', 'parentemail', 'mail', 'emailid']],
  ['branch', 'Branch', ['branch', 'centre', 'center', 'location']],
  ['prog', 'Programme', ['programme', 'program', 'course', 'interestedprogramme', 'interestedin']],
  ['cat', 'Category', ['category', 'leadcategory', 'categories', 'leadtype', 'leadtemperature', 'temperature']],
  ['dob', 'Date of birth', ['dateofbirth', 'dob', 'birthdate', 'birthday']],
  ['age', 'Age', ['age']],
  ['school', 'School', ['school', 'schoolname']],
  ['grade', 'Grade', ['grade', 'class', 'year', 'standard']],
  ['curr', 'Curriculum', ['curriculum', 'board', 'syllabus']],
  ['src', 'Source', ['source', 'leadsource']],
  ['camp', 'Campaign', ['campaign', 'event']],
  ['cslr', 'Counsellor', ['counsellor', 'counselor', 'assignedto', 'owner']],
  ['notes', 'Notes', ['notes', 'remarks', 'comments', 'note']],
  ['wa', 'WhatsApp consent', ['whatsappconsent', 'waconsent', 'whatsappoptin']],
  ['em', 'E-mail consent', ['emailconsent', 'emailoptin']],
  ['ph', 'Phone call consent', ['phonecallconsent', 'callconsent', 'phoneconsent', 'calloptin']],
];
// Bulk update (System Administrator): a sheet from Leads → Export has these as well. The Lead ID is the database key;
// every other column can be changed. "Last updated in CRM" is information only; the "(read-only)" headers come from
// sheets exported before every column became editable – recognised, and not sent.
var UPD_COLS = [
  ['id', 'Lead ID', ['leadid', 'id', 'leadno', 'leadnumber']],
  ['lostReason', 'Lost reason', ['lostreason']],
  ['check', 'CRM check (do not edit)', ['crmcheckdonotedit', 'crmcheck']],
  ['stage', 'Stage', ['stage', 'leadstage']],
  ['status', 'Status', ['status', 'leadstatus']],
  ['_ro', '', ['receivedonreadonly', 'branchreadonly', 'sourcereadonly', 'stagereadonly', 'statusreadonly', 'lastupdatedincrmreadonly']],
];
var EXP_COLS = [
  ['enq', 'Received on'],
  ['id', 'Lead ID'],
  ['student', 'Student name'],
  ['parent', 'Parent name'],
  ['phone', 'Mobile'],
  ['email', 'E-mail'],
  ['branch', 'Branch'],
  ['prog', 'Programme'],
  ['cat', 'Category'],
  ['lostReason', 'Lost reason'],
  ['dob', 'Date of birth'],
  ['school', 'School'],
  ['grade', 'Grade'],
  ['curr', 'Curriculum'],
  ['src', 'Source'],
  ['camp', 'Campaign'],
  ['cslr', 'Counsellor'],
  ['notes', 'Notes'],
  ['wa', 'WhatsApp consent'],
  ['em', 'E-mail consent'],
  ['ph', 'Phone call consent'],
  ['stage', 'Stage'],
  ['status', 'Status'],
  ['updated', 'Last updated in CRM (read-only)'],
  ['check', 'CRM check (do not edit)'],
];
var hdrKey = function (h) {
  return String(h == null ? '' : h)
    .toLowerCase()
    .replace(/[^a-z]/g, '');
};
function xmlEsc(v) {
  // control characters (other than tab and line breaks) are not allowed in XML and would break the workbook
  return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}
function saveBlob(blob, name) {
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(function () {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
}

// --- .xlsx reader (first sheet)
function readXlsx(buf) {
  var dv = new DataView(buf),
    u8 = new Uint8Array(buf),
    td = new TextDecoder();
  var eocd = buf.byteLength - 22;
  while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0) return Promise.reject(new Error('This is not an Excel .xlsx file – save it as .xlsx or CSV'));
  var n = dv.getUint16(eocd + 10, true),
    p = dv.getUint32(eocd + 16, true),
    files = {};
  for (var i = 0; i < n; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    var nl = dv.getUint16(p + 28, true),
      el = dv.getUint16(p + 30, true),
      cl = dv.getUint16(p + 32, true);
    files[td.decode(u8.subarray(p + 46, p + 46 + nl))] = {
      method: dv.getUint16(p + 10, true),
      size: dv.getUint32(p + 20, true),
      at: dv.getUint32(p + 42, true),
    };
    p += 46 + nl + el + cl;
  }
  function text(name) {
    var f = files[name];
    if (!f) return Promise.resolve(null);
    var start = f.at + 30 + dv.getUint16(f.at + 26, true) + dv.getUint16(f.at + 28, true),
      data = u8.slice(start, start + f.size);
    if (f.method === 0) return Promise.resolve(td.decode(data));
    if (f.method !== 8 || typeof DecompressionStream === 'undefined')
      return Promise.reject(new Error('This browser cannot read the file – save it as CSV and upload that'));
    return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
  }
  var parse = function (s) {
    return new DOMParser().parseFromString(s, 'application/xml');
  };
  var all = function (node, tag) {
    return Array.prototype.slice.call(node.getElementsByTagNameNS('*', tag));
  };
  return Promise.all([text('xl/workbook.xml'), text('xl/_rels/workbook.xml.rels'), text('xl/sharedStrings.xml')]).then(
    function (x) {
      if (!x[0]) throw new Error('This is not an Excel .xlsx file – save it as .xlsx or CSV');
      var sheet = all(parse(x[0]), 'sheet')[0];
      var rid =
        sheet &&
        (sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ||
          sheet.getAttribute('r:id'));
      var rel =
        x[1] &&
        all(parse(x[1]), 'Relationship').filter(function (r) {
          return r.getAttribute('Id') === rid;
        })[0];
      var target = rel ? rel.getAttribute('Target').replace(/^\/?(xl\/)?/, '') : 'worksheets/sheet1.xml';
      var shared = x[2]
        ? all(parse(x[2]), 'si').map(function (si) {
            return all(si, 't')
              .map(function (t) {
                return t.textContent;
              })
              .join('');
          })
        : [];
      return text('xl/' + target).then(function (s) {
        if (!s) throw new Error('The first sheet of the workbook is empty');
        var out = [];
        all(parse(s), 'row').forEach(function (r) {
          var rn = +r.getAttribute('r') || out.length + 1,
            cells = [];
          all(r, 'c').forEach(function (c, k) {
            var ref = c.getAttribute('r') || '',
              col = 0,
              m = ref.match(/^[A-Z]+/);
            if (m) {
              for (var j = 0; j < m[0].length; j++) col = col * 26 + (m[0].charCodeAt(j) - 64);
            } else col = k + 1;
            var t = c.getAttribute('t'),
              v = all(c, 'v')[0],
              val = '';
            if (t === 's') val = shared[+(v ? v.textContent : -1)] || '';
            else if (t === 'inlineStr')
              val = all(c, 't')
                .map(function (x2) {
                  return x2.textContent;
                })
                .join('');
            else if (t === 'b') val = v && v.textContent === '1' ? 'Yes' : 'No';
            else val = v ? v.textContent : '';
            cells[col - 1] = val;
          });
          out.push({ n: rn, cells: cells });
        });
        return out;
      });
    },
  );
}
// --- CSV reader (comma, semicolon or tab; quoted fields)
function readCsv(s) {
  s = s.replace(/^﻿/, '');
  var first = s.split(/\r?\n/)[0] || '',
    d = [',', ';', '\t'].sort(function (a, b) {
      return first.split(b).length - first.split(a).length;
    })[0];
  var rows = [],
    row = [],
    f = '',
    q = false;
  for (var i = 0; i < s.length; i++) {
    var ch = s[i];
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          f += '"';
          i++;
        } else q = false;
      } else f += ch;
    } else if (ch === '"') q = true;
    else if (ch === d) {
      row.push(f);
      f = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(f);
      rows.push(row);
      row = [];
      f = '';
    } else f += ch;
  }
  if (f || row.length) {
    row.push(f);
    rows.push(row);
  }
  return rows.map(function (cells, k) {
    return { n: k + 1, cells: cells };
  });
}
/** Sheet rows → lead rows (by header names), with Excel date numbers turned into dates. */
function sheetToLeads(rows) {
  rows = rows.filter(function (r) {
    return r.cells.some(function (c) {
      return String(c == null ? '' : c).trim();
    });
  });
  if (!rows.length) throw new Error('The sheet is empty');
  var head = rows[0].cells.map(hdrKey),
    map = {},
    unknown = [];
  head.forEach(function (h, i) {
    if (!h) return;
    var col = IMP_COLS.concat(UPD_COLS).filter(function (c) {
      return c[2].indexOf(h) >= 0;
    })[0];
    if (col && col[0] === '_ro') return;
    if (col && map[col[0]] === undefined) map[col[0]] = i;
    else unknown.push(rows[0].cells[i]);
  });
  var update = map.id !== undefined;
  var missing = (update ? [] : ['enq', 'student', 'parent', 'phone']).filter(function (k) {
    return map[k] === undefined;
  });
  if (missing.length)
    throw new Error(
      'The first row must have the column names. Missing: ' +
        missing
          .map(function (k) {
            return IMP_COLS.filter(function (c) {
              return c[0] === k;
            })[0][1].replace(' *', '');
          })
          .join(', ') +
        ' – download the template to see them',
    );
  var leads = rows.slice(1).map(function (r) {
    var o = { row: r.n };
    Object.keys(map).forEach(function (k) {
      var v = r.cells[map[k]];
      o[k] = v == null ? '' : String(v).trim();
    });
    if (/^\d{4,6}(\.\d+)?$/.test(o.dob || ''))
      o.dob = new Date(Date.UTC(1899, 11, 30) + Math.floor(+o.dob) * 864e5).toISOString().slice(0, 10);
    // an Excel date-time cell arrives as a number (days since 1899-12-30, the fraction is the time of day)
    if (/^\d{4,6}(\.\d+)?$/.test(o.enq || '')) {
      var t = new Date(Date.UTC(1899, 11, 30) + Math.round(+o.enq * 864e5 / 1000) * 1000),
        p2 = function (n) {
          return String(n).padStart(2, '0');
        };
      o.enq =
        p2(t.getUTCDate()) + '/' + p2(t.getUTCMonth() + 1) + '/' + t.getUTCFullYear() + ' ' +
        p2(t.getUTCHours()) + ':' + p2(t.getUTCMinutes()) + ':' + p2(t.getUTCSeconds());
    }
    return o;
  });
  return { leads: leads, unknown: unknown, update: update };
}

// --- .xlsx template (stored zip, no compression)
function crc32(u8) {
  var t =
    crc32.t ||
    (crc32.t = (function () {
      var t2 = new Uint32Array(256);
      for (var n2 = 0; n2 < 256; n2++) {
        var c = n2;
        for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t2[n2] = c >>> 0;
      }
      return t2;
    })());
  var c2 = 0xffffffff;
  for (var i = 0; i < u8.length; i++) c2 = t[(c2 ^ u8[i]) & 255] ^ (c2 >>> 8);
  return (c2 ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
  var enc = new TextEncoder(),
    parts = [],
    cd = [],
    off = 0;
  files.forEach(function (f) {
    var nm = enc.encode(f.name),
      d = enc.encode(f.text),
      crc = crc32(d);
    var lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true);
    lh.setUint16(12, 0x21, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, d.length, true);
    lh.setUint32(22, d.length, true);
    lh.setUint16(26, nm.length, true);
    parts.push(new Uint8Array(lh.buffer), nm, d);
    var ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(14, 0x21, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, d.length, true);
    ch.setUint32(24, d.length, true);
    ch.setUint16(28, nm.length, true);
    ch.setUint32(42, off, true);
    cd.push(new Uint8Array(ch.buffer), nm);
    off += 30 + nm.length + d.length;
  });
  var size = cd.reduce(function (a, b) {
      return a + b.length;
    }, 0),
    e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, size, true);
  e.setUint32(16, off, true);
  return new Blob(parts.concat(cd, [new Uint8Array(e.buffer)]), {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}
/** merges: ranges such as 'A2:A4'; the first cell of each gets style 2 (centred vertically), the others stay empty. */
function sheetXml(rows, widths, merges) {
  var top = {};
  (merges || []).forEach(function (m) {
    top[m.split(':')[0]] = 1;
  });
  var L = function (i) {
    var s = '';
    i++;
    while (i) {
      var m = (i - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      i = Math.floor((i - 1) / 26);
    }
    return s;
  };
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>' +
    widths
      .map(function (w, i) {
        return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>';
      })
      .join('') +
    '</cols><sheetData>' +
    rows
      .map(function (r, ri) {
        return (
          '<row r="' +
          (ri + 1) +
          '">' +
          r
            .map(function (v, ci) {
              if (typeof v === 'number' && isFinite(v))
                return '<c r="' + L(ci) + (ri + 1) + '"><v>' + v + '</v></c>'; // a number Excel can add up
              return v === '' || v == null
                ? ''
                : '<c r="' +
                    L(ci) +
                    (ri + 1) +
                    (top[L(ci) + (ri + 1)] ? '" s="2' : /\n/.test(String(v)) ? '" s="1' : '') + // style 1: wrap text, so each line shows on its own line
                    '" t="inlineStr"><is><t xml:space="preserve">' +
                    xmlEsc(v) +
                    '</t></is></c>';
            })
            .join('') +
          '</row>'
        );
      })
      .join('') +
    '</sheetData>' +
    (merges && merges.length
      ? '<mergeCells count="' +
        merges.length +
        '">' +
        merges
          .map(function (m) {
            return '<mergeCell ref="' + m + '"/>';
          })
          .join('') +
        '</mergeCells>'
      : '') +
    '</worksheet>'
  );
}
/** Workbook parts for the template (also used by the test of the reader). */
window.lofLeadTemplate = function () {
  var brs = optBranches(),
    progs = (S.programs || []).filter(function (p) {
      return p.active !== false;
    });
  var srcs = ((S.cfg && S.cfg.sources) || [])
    .filter(function (s) {
      return s.en;
    })
    .map(function (s) {
      return s.n;
    });
  var cs = (S.staff || []).filter(function (s) {
    return (
      s.role === 'Counsellor' &&
      s.status !== 'Inactive' &&
      brs.some(function (b) {
        return staffBranches(s).includes(b[0]);
      })
    );
  });
  var cats = ['New', 'Hot', 'Warm', 'Cold', 'No Response', 'Lost Lead'],
    yn = ['Yes', 'No'];
  var lists = [['Branch', 'Programme', 'Category', 'Source', 'Counsellor (branch)', 'Consent']];
  for (var i = 0; i < Math.max(brs.length, progs.length, cats.length, srcs.length, cs.length, 2); i++) {
    lists.push([
      brs[i] ? brs[i][1] : '',
      progs[i] ? progs[i].name : '',
      cats[i] || '',
      srcs[i] || '',
      cs[i] ? cs[i].name + ' (' + staffBranchNames(cs[i]) + ')' : '',
      yn[i] || '',
    ]);
  }
  var notes = [
    ['How to fill in the Leads sheet'],
    ['One lead per row. Keep the first row (column names) as it is.'],
    [
      'Required: Received on, Student name, Parent name, Mobile (with country code, e.g. +971 50 123 4567).',
    ],
    ['Indian 10-digit mobiles (9876543210) get +91 added automatically; other numbers need their country code.'],
    [
      'Received on (first column): the date and time the enquiry came in, as 20/11/2026 19:09:12 – UAE time for UAE branches, India time for India branches.',
    ],
    ['Branch and Source can be left empty – the values chosen in the import window are used.'],
    ['Programme is optional – a lead without one is assigned by branch, and the counsellor chooses the programme later.'],
    ['Category: New, Hot, Warm, Cold, No Response or Lost Lead, as in your data. Empty = New. Lost Lead rows are imported as lost.'],
    ['Date of birth as 31/05/2014. Consent columns: Yes or No (empty = Yes).'],
    [
      'Counsellor is optional – leads without one are assigned by the routing rules. Write the name only, e.g. Priya Nair.',
    ],
    ['Valid names are on the "Valid values" sheet. At most 2000 rows per file.'],
  ];
  var M = 'http://schemas.openxmlformats.org/',
    ws = M + 'officeDocument/2006/relationships/worksheet',
    sh = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  return zipStore([
    {
      name: '[Content_Types].xml',
      text:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="' +
        M +
        'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="' +
        sh +
        'sheet.main+xml"/>' +
        [1, 2, 3]
          .map(function (k) {
            return '<Override PartName="/xl/worksheets/sheet' + k + '.xml" ContentType="' + sh + 'worksheet+xml"/>';
          })
          .join('') +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      text:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="' +
        M +
        'package/2006/relationships"><Relationship Id="rId1" Type="' +
        M +
        'officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    },
    {
      name: 'xl/workbook.xml',
      text:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="' +
        M +
        'spreadsheetml/2006/main" xmlns:r="' +
        M +
        'officeDocument/2006/relationships"><sheets><sheet name="Leads" sheetId="1" r:id="rId1"/><sheet name="Valid values" sheetId="2" r:id="rId2"/><sheet name="How to fill" sheetId="3" r:id="rId3"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      text:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="' +
        M +
        'package/2006/relationships">' +
        [1, 2, 3]
          .map(function (k) {
            return '<Relationship Id="rId' + k + '" Type="' + ws + '" Target="worksheets/sheet' + k + '.xml"/>';
          })
          .join('') +
        '</Relationships>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      text: sheetXml(
        [
          IMP_COLS.map(function (c) {
            return c[1];
          }),
        ],
        IMP_COLS.map(function (c) {
          return Math.max(14, c[1].length + 4);
        }),
      ),
    },
    { name: 'xl/worksheets/sheet2.xml', text: sheetXml(lists, [22, 28, 12, 14, 34, 10]) },
    { name: 'xl/worksheets/sheet3.xml', text: sheetXml(notes, [110]) },
  ]);
};
window.lofReadSheet = function (buf, isCsv) {
  return (isCsv ? Promise.resolve(readCsv(new TextDecoder().decode(buf))) : readXlsx(buf)).then(sheetToLeads);
};
ACT.impTemplate = function () {
  saveBlob(window.lofLeadTemplate(), 'lead-import-template.xlsx');
};

// --- the import window: choose file → check every row → import
function impState() {
  if (!S.imp) {
    var brs = optBranches();
    S.imp = {
      opts: {
        branch: brs.length === 1 ? brs[0][0] : '',
        prog: '',
        src: 'Walk-in',
        cat: '',
        send: false,
        dups: false,
      },
    };
  }
  return S.imp;
}
ACT.openLeadImport = function () {
  S.imp = null;
  impState();
  openModal('leadImport', { step: 'pick' });
};
// Bulk update view: what will change per lead (check), then what was updated (done)
function impUpdateView(st, done) {
  var res = st.res || { results: [], summary: {} },
    s = res.summary;
  var ord = { error: 0, conflict: 1, ready: 2, updated: 3, same: 4 };
  var show = res.results
    .filter(function (r) {
      return !done || r.status !== 'updated';
    })
    .sort(function (a, b) {
      return ord[a.status] - ord[b.status] || a.row - b.row;
    });
  var badge = function (r) {
    var k = {
      ready: ['Will update', 'ok'],
      updated: ['Updated', 'ok'],
      same: ['No changes', ''],
      conflict: ['Changed in CRM since export', 'warn'],
      error: ['Error', 'crit'],
    }[r.status] || [r.status, ''];
    return bdg(k[0], k[1]) + '<div class="muted xs" style="margin-top:4px">' + (r.changes ? r.changes.map(esc).join('<br>') : esc(r.message)) + '</div>';
  };
  var tbl = show.length
    ? '<div style="max-height:52vh;overflow:auto;border:1px solid var(--line);border-radius:8px"><table class="tbl"><thead><tr><th>Row</th><th>Lead ID</th><th>Student</th><th>Changes / check</th></tr></thead><tbody>' +
      show
        .map(function (r) {
          return (
            '<tr><td class="mono">' + r.row + '</td><td class="mono">' + esc(r.id || '—') + '</td><td>' + esc(r.student) + '</td><td>' + badge(r) + '</td></tr>'
          );
        })
        .join('') +
      '</tbody></table></div>'
    : '';
  var head = done
    ? '<div class="banner" style="background:var(--ok-bg);color:var(--ok);display:block;margin-bottom:12px"><b>' +
      s.updated + ' lead' + (s.updated === 1 ? '' : 's') + ' updated</b> from ' + esc(st.file) + '.' +
      (show.length ? ' The rows below were not updated.' : '') + '</div>'
    : '<p class="sm" style="margin-top:0"><b>' + esc(st.file) + '</b> (bulk update): ' + s.total + ' row' + (s.total === 1 ? '' : 's') +
      ' – <b>' + s.ready + ' will be updated</b>' +
      (s.same ? ', ' + s.same + ' unchanged' : '') +
      (s.conflicts ? ', <b style="color:var(--warn)">' + s.conflicts + ' changed in the CRM since the export</b> (skipped – export again)' : '') +
      (s.errors ? ', <b style="color:var(--crit)">' + s.errors + ' with errors</b> (skipped)' : '') +
      '. Nothing has been saved yet; only the changed cells will be.</p>';
  return {
    title: done ? 'Bulk update finished' : 'Check the changes before updating',
    size: 'lg',
    body: head + tbl,
    foot: done
      ? '<button class="btn" data-act="impReport">' + ic('download') + ' Download results (Excel)</button><button class="btn primary" data-act="impClose">Close</button>'
      : '<button class="btn" data-act="impBack">Back</button><button class="btn" data-act="impReport">' + ic('download') +
        ' Download check (Excel)</button><button class="btn primary" data-act="impGo"' + (s.ready ? '' : ' disabled') +
        '>Update ' + s.ready + ' lead' + (s.ready === 1 ? '' : 's') + '</button>',
  };
}
MODALS.leadImport = function (m) {
  var st = impState(),
    o = st.opts;
  if (st.mode === 'update' && (m.step === 'check' || m.step === 'done')) return impUpdateView(st, m.step === 'done');
  var sel = function (k, label, v, opts, blank) {
    return (
      '<div class="f"><label for="imp_' +
      k +
      '">' +
      label +
      '</label><select id="imp_' +
      k +
      '" data-change="impOpt" data-k="' +
      k +
      '">' +
      (blank ? '<option value="">' + esc(blank) + '</option>' : '') +
      opts
        .map(function (x) {
          return '<option value="' + esc(x[0]) + '"' + (x[0] === v ? ' selected' : '') + '>' + esc(x[1]) + '</option>';
        })
        .join('') +
      '</select></div>'
    );
  };
  if (m.step === 'check' || m.step === 'done') {
    var res = st.res || { results: [], summary: {} },
      s = res.summary,
      done = m.step === 'done';
    // problem rows first, so a few errors are not buried under hundreds of ready rows
    var ord = { error: 0, duplicate: 1, ready: 2, created: 3 };
    var show = (
      done
        ? res.results.filter(function (r) {
            return r.status !== 'created';
          })
        : res.results.slice()
    ).sort(function (a, b) {
      return ord[a.status] - ord[b.status] || a.row - b.row;
    });
    var badge = function (r) {
      var k = {
        ready: ['Ready', 'ok'],
        created: ['Created', 'ok'],
        duplicate: [o.dups && !done ? 'Duplicate – will import' : 'Duplicate – skipped', 'warn'],
        error: ['Error', 'crit'],
      }[r.status] || [r.status, ''];
      return bdg(k[0], k[1]) + ' <span class="muted xs">' + esc(r.message) + '</span>';
    };
    var tbl = show.length
      ? '<div style="max-height:52vh;overflow:auto;border:1px solid var(--line);border-radius:8px"><table class="tbl"><thead><tr><th>Row</th><th>Student</th><th>Parent</th><th>Mobile</th><th>Branch</th><th>Programme</th><th>Category</th><th>Check</th></tr></thead><tbody>' +
        show
          .map(function (r) {
            return (
              '<tr><td class="mono">' +
              r.row +
              '</td><td>' +
              esc(r.student) +
              '</td><td>' +
              esc(r.parent) +
              '</td><td class="mono xs">' +
              esc(r.phone) +
              '</td><td>' +
              esc(r.branch) +
              '</td><td>' +
              esc(r.prog) +
              '</td><td>' +
              (r.cat ? catB(r.cat) : '') +
              '</td><td>' +
              badge(r) +
              '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table></div>'
      : '';
    var head = done
      ? '<div class="banner" style="background:var(--ok-bg);color:var(--ok);display:block;margin-bottom:12px"><b>' +
        s.created +
        ' lead' +
        (s.created === 1 ? '' : 's') +
        ' created</b> from ' +
        esc(st.file) +
        '.' +
        (show.length
          ? ' The rows below were not imported – fix them in the sheet and import just those rows again.'
          : '') +
        '</div>'
      : '<p class="sm" style="margin-top:0"><b>' +
        esc(st.file) +
        '</b>: ' +
        s.total +
        ' row' +
        (s.total === 1 ? '' : 's') +
        ' – <b>' +
        s.ready +
        ' ready</b>' +
        (s.duplicates
          ? ', ' + s.duplicates + ' already in the CRM (' + (o.dups ? 'imported anyway' : 'skipped') + ')'
          : '') +
        (s.errors ? ', <b style="color:var(--crit)">' + s.errors + ' with errors</b> (skipped)' : '') +
        '. Nothing has been created yet.</p>' +
        (st.unknown && st.unknown.length
          ? '<p class="muted xs">Columns not used: ' + esc(st.unknown.join(', ')) + '</p>'
          : '');
    return {
      title: done ? 'Import finished' : 'Check the leads before importing',
      size: 'lg',
      body: head + tbl,
      foot: done
        ? '<button class="btn" data-act="impReport">' +
          ic('download') +
          ' Download results (Excel)</button><button class="btn primary" data-act="impClose">Close</button>'
        : '<button class="btn" data-act="impBack">Back</button><button class="btn" data-act="impReport">' +
          ic('download') +
          ' Download check (Excel)</button><button class="btn primary" data-act="impGo"' +
          (s.ready ? '' : ' disabled') +
          '>Import ' +
          s.ready +
          ' lead' +
          (s.ready === 1 ? '' : 's') +
          '</button>',
    };
  }
  var srcs = ((S.cfg && S.cfg.sources) || [])
    .filter(function (x) {
      return x.en;
    })
    .map(function (x) {
      return [x.n, x.n];
    });
  var progs = (S.programs || [])
    .filter(function (p) {
      return p.active !== false;
    })
    .map(function (p) {
      return [p.id, p.name];
    });
  return {
    title: 'Import leads from Excel',
    size: 'lg',
    body:
      '<p class="sm" style="margin-top:0">Upload an Excel (<b>.xlsx</b>) or <b>CSV</b> file with one lead per row – up to 2000 at a time. <b>Student name</b>, <b>Parent name</b> and <b>Mobile</b> are required. Every row is checked first; nothing is created until you confirm.</p>' +
      (isSysAdminImp()
        ? '<p class="muted xs" style="margin-top:0">To <b>update existing leads</b> in bulk: use <b>Export</b> on the Leads list, change the cells, and upload that file here – it is recognised by its Lead ID column. Only the changed cells are saved.</p>'
        : '') +
      '<p><button class="btn" data-act="impTemplate">' +
      ic('download') +
      ' Download Excel template</button></p>' +
      '<div class="sec">When a row leaves these empty, use</div><div class="fgrid">' +
      sel('branch', 'Branch', o.branch, optBranches(), 'Must be in the sheet') +
      sel('prog', 'Programme', o.prog, progs, 'None (optional)') +
      sel('src', 'Source', o.src, srcs) +
      '</div>' +
      '<div class="f" style="margin-top:10px"><label style="display:flex;gap:8px;align-items:center;font-weight:400"><input type="checkbox" data-change="impOpt" data-k="send"' +
      (o.send ? ' checked' : '') +
      '> Send the automatic welcome WhatsApp / e-mail to these parents</label>' +
      '<label style="display:flex;gap:8px;align-items:center;font-weight:400;margin-top:6px"><input type="checkbox" data-change="impOpt" data-k="dups"' +
      (o.dups ? ' checked' : '') +
      '> Also import rows whose mobile or e-mail is already in the CRM</label></div>' +
      '<div class="f" style="margin-top:12px"><label for="impFile">Excel or CSV file</label><input type="file" id="impFile" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" data-change="impFile"></div>' +
      (st.leads
        ? '<p class="muted xs">' +
          esc(st.file) +
          ' is loaded (' +
          st.leads.length +
          ' rows). <a href="#" data-act="impCheck">Check it again</a> with these settings, or choose another file.</p>'
        : ''),
    foot: '<button class="btn" data-act="closeModal">Close</button>',
  };
};
CHG.impOpt = function (el) {
  var o = impState().opts,
    k = el.getAttribute('data-k');
  o[k] = el.type === 'checkbox' ? el.checked : el.value;
};
CHG.impFile = function (el) {
  var f = el.files && el.files[0],
    st = impState();
  if (!f) return;
  var isCsv = /\.csv$/i.test(f.name) || f.type === 'text/csv';
  if (!isCsv && !/\.xlsx$/i.test(f.name)) {
    toast('Use an .xlsx or .csv file (older .xls files: open in Excel and save as .xlsx)', 'err');
    el.value = '';
    return;
  }
  f.arrayBuffer()
    .then(function (buf) {
      return window.lofReadSheet(buf, isCsv);
    })
    .then(function (x) {
      if (!x.leads.length) throw new Error('The sheet has column names but no leads below them');
      if (x.leads.length > 2000)
        throw new Error('The sheet has ' + x.leads.length + ' rows – at most 2000 per file, split it');
      if (x.update && !isSysAdminImp())
        throw new Error('This file has a Lead ID column (bulk update) – only a System Administrator can update leads in bulk');
      st.mode = x.update ? 'update' : 'import';
      st.leads = x.leads;
      st.unknown = x.unknown;
      st.file = f.name;
      ACT.impCheck();
    })
    .catch(function (e) {
      el.value = '';
      toast(e.message || 'The file could not be read', 'err');
    });
};
var isSysAdminImp = function () {
  var u = typeof me === 'function' ? me() : null;
  return !!u && u.role === 'System Administrator';
};
var impUrl = function () {
  return impState().mode === 'update' ? '/leads/bulk-update' : '/leads/import';
};
function impBody(dry) {
  var st = impState(),
    o = st.opts;
  if (st.mode === 'update') return { rows: st.leads, dryRun: dry };
  return {
    rows: st.leads,
    defaults: { branch: o.branch, prog: o.prog, src: o.src, cat: o.cat },
    sendMessages: !!o.send,
    allowDuplicates: !!o.dups,
    dryRun: dry,
  };
}
ACT.impCheck = function () {
  var st = impState();
  if (!st.leads) return;
  req('POST', impUrl(), impBody(true))
    .then(function (r) {
      st.res = r;
      st.done = false;
      openModal('leadImport', { step: 'check' });
    })
    .catch(function (e) {
      toast(e.message, 'err');
    });
};
ACT.impBack = function () {
  openModal('leadImport', { step: 'pick' });
};
ACT.impGo = function () {
  var st = impState(),
    btn = document.querySelector('[data-act="impGo"]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = st.mode === 'update' ? 'Updating…' : 'Importing…';
  }
  req('POST', impUrl(), impBody(false))
    .then(function (r) {
      st.res = r;
      st.done = true;
      return reload(true).then(function () {
        openModal('leadImport', { step: 'done' });
      });
    })
    .catch(function (e) {
      if (btn) btn.disabled = false;
      toast(e.message, 'err');
    });
};
ACT.impClose = function () {
  S.imp = null;
  closeModal();
  go('leads');
};
/** A workbook from plain sheets: [{ name, rows: [[cell, …], …], widths: [n, …] }]. */
function xlsxBook(sheets) {
  var M = 'http://schemas.openxmlformats.org/',
    ws = M + 'officeDocument/2006/relationships/worksheet',
    sh = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  var n = sheets.map(function (x, i) {
    return i + 1;
  });
  return zipStore(
    [
      {
        name: '[Content_Types].xml',
        text:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="' +
          M +
          'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="' +
          sh +
          'sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="' +
          sh +
          'styles+xml"/>' +
          n
            .map(function (k) {
              return '<Override PartName="/xl/worksheets/sheet' + k + '.xml" ContentType="' + sh + 'worksheet+xml"/>';
            })
            .join('') +
          '</Types>',
      },
      {
        name: '_rels/.rels',
        text:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="' +
          M +
          'package/2006/relationships"><Relationship Id="rId1" Type="' +
          M +
          'officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      },
      {
        name: 'xl/workbook.xml',
        text:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="' +
          M +
          'spreadsheetml/2006/main" xmlns:r="' +
          M +
          'officeDocument/2006/relationships"><sheets>' +
          sheets
            .map(function (x, i) {
              return '<sheet name="' + xmlEsc(x.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
            })
            .join('') +
          '</sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        text:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="' +
          M +
          'package/2006/relationships">' +
          n
            .map(function (k) {
              return '<Relationship Id="rId' + k + '" Type="' + ws + '" Target="worksheets/sheet' + k + '.xml"/>';
            })
            .join('') +
          '<Relationship Id="rIdStyles" Type="' +
          M +
          'officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
      },
      {
        name: 'xl/styles.xml',
        text:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="' +
          M +
          'spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
          '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
          '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
          '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
          '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
          '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>' +
          '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="center"/></xf></cellXfs>' +
          '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>',
      },
    ].concat(
      sheets.map(function (x, i) {
        return { name: 'xl/worksheets/sheet' + (i + 1) + '.xml', text: sheetXml(x.rows, x.widths, x.merges) };
      }),
    ),
  );
}
/**
 * The import split into accepted and not accepted rows, with every column from the uploaded sheet, the CRM result
 * and the reason, plus a summary with the counts and the most common problems. Works after the check and after
 * the import.
 */
window.lofImportReport = function (st, done) {
  var allowDups = !!(st.opts && st.opts.dups);
  var accepted = function (r) {
    return done ? r.status === 'created' : r.status === 'ready' || (r.status === 'duplicate' && allowDups);
  };
  var label = function (r) {
    if (r.status === 'created') return 'Created';
    if (r.status === 'ready') return 'Ready to import';
    if (r.status === 'duplicate') return accepted(r) ? 'Duplicate – imported anyway' : 'Duplicate – skipped';
    return 'Error';
  };
  var byRow = {};
  (st.leads || []).forEach(function (l) {
    byRow[l.row] = l;
  });
  var cols = IMP_COLS.map(function (c) {
    return c[1].replace(' *', '');
  });
  var line = function (r, extra) {
    var l = byRow[r.row] || {};
    return [r.row, label(r)].concat(extra, IMP_COLS.map(function (c) {
      return l[c[0]] == null ? '' : String(l[c[0]]);
    }));
  };
  var res = (st.res && st.res.results) || [];
  var ok = res.filter(accepted),
    bad = res.filter(function (r) {
      return !accepted(r);
    });
  var byRowNo = function (a, b) {
    return a.row - b.row;
  };
  ok.sort(byRowNo);
  bad.sort(byRowNo);
  // most common problems: the same message with the cell values taken out
  var why = {};
  bad.forEach(function (r) {
    String(r.message || label(r))
      .split('; ')
      .forEach(function (m) {
        m = m
          .replace(/"[^"]*"/g, '…')
          .replace(/row \d+/g, 'row …')
          .replace(/(LD|ST|OP)-[\w-]+/g, '…');
        why[m] = (why[m] || 0) + 1;
      });
  });
  var whyRows = Object.keys(why)
    .sort(function (a, b) {
      return why[b] - why[a];
    })
    .map(function (k) {
      return [k, String(why[k])];
    });
  var dupSkipped = bad.filter(function (r) {
      return r.status === 'duplicate';
    }).length,
    errs = bad.length - dupSkipped;
  var summary = [
    ['Lead import ' + (done ? 'results' : 'check')],
    ['File', st.file || ''],
    [done ? 'Imported on' : 'Checked on', new Date().toLocaleString('en-GB')],
    [],
    ['Rows in the sheet', String(res.length)],
    [done ? 'Accepted (leads created)' : 'Accepted (ready to import)', String(ok.length)],
    ['Not accepted', String(bad.length)],
    ['   with errors', String(errs)],
    ['   already in the CRM (skipped)', String(dupSkipped)],
    [],
  ].concat(whyRows.length ? [['Why rows were not accepted', 'Rows']].concat(whyRows) : []);
  var w = [8, 26].concat(
    cols.map(function (c) {
      return Math.max(14, c.length + 4);
    }),
  );
  return xlsxBook([
    { name: 'Summary', rows: summary, widths: [60, 40] },
    {
      name: 'Accepted (' + ok.length + ')',
      rows: [['Row', 'Result', done ? 'Lead ID' : 'Note'].concat(cols)].concat(
        ok.map(function (r) {
          return line(r, [done ? r.id || '' : r.status === 'duplicate' ? r.message : '']);
        }),
      ),
      widths: [8, 26, 16].concat(w.slice(2)),
    },
    {
      name: 'Not accepted (' + bad.length + ')',
      rows: [['Row', 'Result', 'Reason'].concat(cols)].concat(
        bad.map(function (r) {
          return line(r, [r.message || '']);
        }),
      ),
      widths: [8, 26, 70].concat(w.slice(2)),
    },
  ]);
};
/** Bulk update report: summary, the leads updated (or to be updated) with their changes, and the rows not updated. */
window.lofUpdateReport = function (st, done) {
  var res = (st.res && st.res.results) || [],
    s = (st.res && st.res.summary) || {};
  var okStatus = done ? 'updated' : 'ready';
  var ok = res.filter(function (r) {
      return r.status === okStatus;
    }),
    bad = res.filter(function (r) {
      return r.status === 'error' || r.status === 'conflict';
    });
  var lbl = { error: 'Error', conflict: 'Changed in CRM since export' };
  return xlsxBook([
    {
      name: 'Summary',
      rows: [
        ['Lead bulk update ' + (done ? 'results' : 'check')],
        ['File', st.file || ''],
        [done ? 'Updated on' : 'Checked on', new Date().toLocaleString('en-GB')],
        [],
        ['Rows in the sheet', String(res.length)],
        [done ? 'Leads updated' : 'Leads to be updated', String(ok.length)],
        ['Unchanged (left as is)', String(s.same || 0)],
        ['Changed in the CRM since the export (skipped)', String(s.conflicts || 0)],
        ['With errors (skipped)', String(s.errors || 0)],
      ],
      widths: [50, 40],
    },
    {
      name: (done ? 'Updated (' : 'To update (') + ok.length + ')',
      rows: [['Row', 'Lead ID', 'Student', 'Changes']].concat(
        ok.map(function (r) {
          return [r.row, r.id, r.student, (r.changes || []).join('; ')];
        }),
      ),
      widths: [8, 16, 26, 110],
    },
    {
      name: 'Not updated (' + bad.length + ')',
      rows: [['Row', 'Lead ID', 'Student', 'Result', 'Reason']].concat(
        bad.map(function (r) {
          return [r.row, r.id || '', r.student, lbl[r.status] || r.status, r.message];
        }),
      ),
      widths: [8, 16, 26, 28, 90],
    },
  ]);
};
ACT.impReport = function () {
  var st = impState();
  if (!st.res) return;
  var done = !!st.done,
    base = String(st.file || 'leads').replace(/\.(xlsx|csv)$/i, '');
  if (st.mode === 'update')
    return saveBlob(window.lofUpdateReport(st, done), base + (done ? ' - update results.xlsx' : ' - update check.xlsx'));
  saveBlob(window.lofImportReport(st, done), base + (done ? ' - import results.xlsx' : ' - import check.xlsx'));
};
// Leads → Export (System Administrator): the leads in the current filtered view, Lead ID in column 2. Edit the cells
// and upload the same file through Import leads to update them (bulk update).
// Communication columns added after the lead columns when the export is "with communication log". Bulk update
// ignores them (shown as "Columns not used"), so the same file can still be uploaded to update leads.
var EXP_COMM_COLS = [
  ['commTotal', 'Communications (total)'],
  ['commWa', 'WhatsApp messages'],
  ['commEmail', 'E-mails'],
  ['commCalls', 'Phone calls'],
  ['commLast', 'Last communication on'],
  ['commLog', 'Communication log (date · mode · direction · status · details · by · message)'],
];
var EXP_LOG_COLS = [
  ['lead', 'Lead ID'],
  ['student', 'Student name'],
  ['parent', 'Parent name'],
  ['when', 'Date and time'],
  ['mode', 'Mode'],
  ['dir', 'Direction'],
  ['status', 'Status'],
  ['about', 'Template / subject / call outcome'],
  ['dur', 'Call duration'],
  ['by', 'Done by'],
  ['text', 'Message / call notes'],
  ['remarks', 'Remarks'],
];
// Leads → Export first asks whether the communication log goes with it.
ACT.leadExport = function () {
  if (!isSysAdminImp()) return toast('Only a System Administrator can export leads', 'err');
  var n = (typeof filteredLeads === 'function' ? filteredLeads() : []).length;
  if (!n) return toast('No leads in the current view to export', 'err');
  openModal('leadExportAsk', { n: n });
};
MODALS.leadExportAsk = function (m) {
  var card = function (comms, title, text) {
    return (
      '<button type="button" class="card" data-act="leadExportGo" data-comms="' +
      comms +
      '" style="text-align:left;padding:14px;border:1px solid var(--line);border-radius:8px;cursor:pointer;background:var(--card,transparent);color:inherit;font:inherit">' +
      '<b style="display:flex;align-items:center;gap:8px;margin-bottom:6px">' +
      ic('download') +
      ' ' +
      title +
      '</b><span class="muted xs">' +
      text +
      '</span></button>'
    );
  };
  return {
    title: 'Export ' + m.n + ' lead' + (m.n === 1 ? '' : 's'),
    body:
      '<p style="margin-top:0">Do you want the communication log in the export?</p>' +
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">' +
      card('0', 'Without communication log', 'The lead details only, as before. The file can be edited and uploaded again to update leads.') +
      card(
        '1',
        'With communication log',
        'Also every WhatsApp message, e-mail and phone call with each lead – date, mode, direction, status, message and who did it – on the lead\'s row, plus a Communication log sheet with one row per communication.',
      ) +
      '</div>',
    foot: '<button class="btn" data-act="closeModal">Cancel</button>',
  };
};
ACT.leadExportGo = function (d) {
  if (!isSysAdminImp()) return toast('Only a System Administrator can export leads', 'err');
  var withComms = !!(d && d.comms === '1');
  closeModal();
  var list = typeof filteredLeads === 'function' ? filteredLeads() : [];
  var ids = list.map(function (l) {
    return l.id;
  });
  if (!ids.length) return toast('No leads in the current view to export', 'err');
  toast(
    'Preparing ' + ids.length + ' lead' + (ids.length === 1 ? '' : 's') + (withComms ? ' with the communication log' : '') + '…',
    'ok',
  );
  req('POST', '/leads/export', withComms ? { ids: ids, comms: true } : { ids: ids })
    .then(function (r) {
      var cols = withComms ? EXP_COLS.concat(EXP_COMM_COLS) : EXP_COLS;
      var rows = [
        cols.map(function (c) {
          return c[1];
        }),
      ].concat(
        r.rows.map(function (x) {
          return cols.map(function (c) {
            return x[c[0]] == null ? '' : String(x[c[0]]);
          });
        }),
      );
      var notes = [
        ['How to update leads in bulk'],
        ['1. Change any cell you want on the Leads sheet – except the Lead ID (column B) and the CRM check column.'],
        ['2. Last updated in CRM is for information only. Branch moves take the programme and counsellor rules of the new branch.'],
        ['3. An empty cell leaves the value as it is. To clear an optional field (e-mail, programme, school, notes …) write -'],
        ['4. Upload the file through Leads → Import leads. Every row is checked first; nothing is saved until you confirm.'],
        ['5. Rows changed in the CRM after this export are skipped – export again for those.'],
        ['Category: New, Hot, Warm, Cold, No Response or Lost Lead (Lost Lead needs a Lost reason). Consents: Yes or No.'],
        ['Status: Open, Lost or Closed (Converted only through Create opportunity). Stage: New Lead, Contacted or Qualified.'],
        ['Received on: date and time in the branch time, e.g. 20/11/2026 19:09:12. Counsellor: - leaves the lead unassigned.'],
      ];
      var t = new Date(),
        p2 = function (n) {
          return String(n).padStart(2, '0');
        };
      var sheets = [
        {
          name: 'Leads',
          rows: rows,
          widths: cols.map(function (c) {
            return c[0] === 'commLog' ? 120 : Math.max(12, Math.min(40, c[1].length + 4));
          }),
        },
      ];
      if (withComms) {
        var who = {};
        r.rows.forEach(function (x) {
          who[x.id] = x;
        });
        // One group per lead: Lead ID, student and parent once (merged down), its communications beside them
        var logRows = [
            EXP_LOG_COLS.map(function (c) {
              return c[1];
            }),
          ],
          merges = [],
          ent = r.comms || [];
        for (var i = 0; i < ent.length; ) {
          var j = i;
          while (j + 1 < ent.length && ent[j + 1].lead === ent[i].lead) j++;
          for (var k = i; k <= j; k++) {
            var e = ent[k],
              l = who[e.lead] || {};
            logRows.push(
              EXP_LOG_COLS.map(function (c) {
                if (k > i && (c[0] === 'lead' || c[0] === 'student' || c[0] === 'parent')) return '';
                var v = c[0] === 'student' || c[0] === 'parent' ? l[c[0]] : e[c[0]];
                v = v == null ? '' : String(v);
                return v.length > 32000 ? v.slice(0, 32000) + '…' : v;
              }),
            );
          }
          if (j > i) {
            var r1 = logRows.length - (j - i),
              r2 = logRows.length;
            ['A', 'B', 'C'].forEach(function (col) {
              merges.push(col + r1 + ':' + col + r2);
            });
          }
          i = j + 1;
        }
        sheets.push({
          name: 'Communication log',
          rows: logRows,
          merges: merges,
          widths: [14, 20, 20, 17, 12, 11, 18, 30, 10, 18, 90, 40],
        });
        notes.push(
          [''],
          ['Communication log: the last columns of the Leads sheet and the Communication log sheet are for information only.'],
          ['They are not read when the file is uploaded to update leads.'],
        );
      }
      sheets.push({ name: 'How to update', rows: notes, widths: [120] });
      saveBlob(
        xlsxBook(sheets),
        'leads-export-' +
          (withComms ? 'with-communication-' : '') +
          t.getFullYear() +
          p2(t.getMonth() + 1) +
          p2(t.getDate()) +
          '-' +
          p2(t.getHours()) +
          p2(t.getMinutes()) +
          '.xlsx',
      );
      toast(
        r.rows.length + ' leads exported' + (withComms ? ' with ' + (r.comms || []).length + ' communications' : ''),
        'ok',
      );
    })
    .catch(function (e) {
      toast(e.message, 'err');
    });
};
var _leadsImp = PAGES.leads;
PAGES.leads = function (rt) {
  var h = _leadsImp(rt);
  return can('leads', 'C')
    ? h.replace(
        '<button class="btn primary" data-act="openNewLead">',
        (isSysAdminImp() ? '<button class="btn" data-act="leadExport">' + ic('download') + ' Export</button>' : '') +
          '<button class="btn" data-act="openLeadImport">' +
          ic('list') +
          ' Import leads</button><button class="btn primary" data-act="openNewLead">',
      )
    : h;
};
