import type { Repo } from '../lib/db';

type Guardian = { id?: string; email?: string; name?: string };
type Identity = { parent_id: string; name_key: string };

// Match SQLite's lower() so an imported address resolves the same way as a new one.
const contactKey = (value: unknown) => String(value ?? '').trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Resolve guardian identities and queue their writes for the student's transaction. */
export class ParentIdentities {
  readonly statements: D1PreparedStatement[] = [];
  private readonly pending = new Map<string, Identity>();

  constructor(private readonly repo: Repo) {}

  async assign(guardians: Guardian[], previous: Guardian[] = [], test = this.repo.isTest): Promise<string | undefined> {
    for (const guardian of guardians) {
      if (!guardian || typeof guardian !== 'object') return 'Parent or guardian details are invalid.';
      const email = contactKey(guardian.email);
      const name = contactKey(guardian.name);
      const retained = previous.find((old) => old.id && old.id === guardian.id) ||
        previous.find((old) => old.id && email && contactKey(old.email) === email);
      delete guardian.id;
      if (!email) {
        if (retained) guardian.id = retained.id;
        continue;
      }
      if (!name) return 'Enter the parent or guardian name for this email.';
      const scope = test ? 1 : 0;
      const key = `${scope}:${email}`;
      const known = this.pending.get(key) || await this.repo.db.prepare(
        'SELECT parent_id,name_key FROM parent_email_identities WHERE is_test=? AND email=?',
      ).bind(scope, email).first<Identity>();
      if ((known && retained && known.parent_id !== retained.id) ||
          (known && !retained && (!known.name_key || known.name_key !== name))) {
        return 'This parent email is already recorded with different guardian details. Verify the existing guardian or use a different email.';
      }
      const id = retained?.id || known?.parent_id ||
        (test ? 'TST-PAR-' : 'PAR-') + crypto.randomUUID().replaceAll('-', '').toUpperCase();
      guardian.id = id;
      if (!known) {
        this.statements.push(this.repo.db.prepare(
          'INSERT INTO parent_email_identities (is_test,email,parent_id,name_key) VALUES (?,?,?,?)',
        ).bind(scope, email, id, name));
      } else if (retained && name && known.name_key !== name) {
        this.statements.push(this.repo.db.prepare(
          'UPDATE parent_email_identities SET name_key=? WHERE is_test=? AND email=? AND parent_id=?',
        ).bind(name, scope, email, id));
      }
      this.pending.set(key, { parent_id: id, name_key: name });
    }
  }
}
