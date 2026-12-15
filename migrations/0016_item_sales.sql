-- Item Sell: additional items (kits, apparel …) sold at the front desk from branch stock, with a GST invoice.
-- Items and sales are documents (docs.type 'item' and 'sale'); stock is a table of its own so that a sale can take
-- stock and fail as a whole when there is not enough (CHECK), whatever other counters are selling at that moment.

CREATE TABLE IF NOT EXISTS item_stock (
  item_id  TEXT NOT NULL,
  branch   TEXT NOT NULL,
  qty      INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
  PRIMARY KEY (item_id, branch)
);

-- One SKU per item, and one sale per checkout (ref2 = the checkout key, so a repeated click cannot sell twice)
CREATE UNIQUE INDEX IF NOT EXISTS ux_item_sku ON docs(ref1) WHERE type='item';
CREATE UNIQUE INDEX IF NOT EXISTS ux_sale_key ON docs(ref2) WHERE type='sale';

-- Rights (Settings → Roles & Permissions): Reception looks up stock and price and sells; only the System Administrator
-- adds, changes or deletes items, prices and stock; Management looks on. Only added where missing, so later changes are never overwritten.
UPDATE settings SET data = json_insert(data,
  '$.item_sales', json('{"Counsellor":"","Centre Administrator":"","Admissions Head":"","Reception":"VC","Management":"V","System Administrator":"VCED"}'),
  '$.inventory', json('{"Counsellor":"","Centre Administrator":"","Admissions Head":"","Reception":"V","Management":"V","System Administrator":"VCED"}'))
WHERE key = 'perms';
