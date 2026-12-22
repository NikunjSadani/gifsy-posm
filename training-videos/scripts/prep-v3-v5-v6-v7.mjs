// Demo-data prep for the 2026-12-21 re-record of videos 3, 5, 6, 7. LOCAL DEMO ONLY (posm_demo).
// Run AFTER seed-demo.mjs + v9-prep-auditor-admin.mjs. Re-runnable (idempotent).
//
// Why: the seed inserts installations directly, so their auditor assignment does not look like the
// real flow, where an installation is auto-assigned to an auditor the moment it is submitted and an
// auditor who proposes an element change stays assigned while HO decides:
//  1. Element-change-pending installations (reclassifyStatus = PENDING) are assigned to the auditor
//     who proposed the change (seed leaves them unassigned → a false red "no auditor" banner).
//  2. assignedAt = receivedAt + 10 min (auto-assign on submission) wherever the seed/re-share left it
//     null or later than that — so "Avg time to decide" / "Oldest pending" on the Team page read like
//     real work, not "0 h". Only rows where that keeps assignedAt <= auditedAt are touched.
// Never touches anything else.
import path from 'node:path';
import { createRequire } from 'node:module';
import { REPO } from '../kit/kit.mjs';

const { Client } = createRequire(path.join(REPO, 'api', 'package.json'))('pg');
const pg = new Client({ connectionString: 'postgresql://postgres@localhost:5433/posm_demo' });
await pg.connect();
try {
  await pg.query('BEGIN');
  const a = await pg.query(
    `UPDATE installations SET "assignedAuditorId" = "reclassifyProposedById"
       WHERE status = 'SUBMITTED' AND "reclassifyStatus" = 'PENDING' AND "assignedAuditorId" IS NULL
         AND "reclassifyProposedById" IS NOT NULL`,
  );
  const b = await pg.query(
    `UPDATE installations SET "assignedAt" = "receivedAt" + interval '10 minutes',
            "assignedAuditorId" = COALESCE("assignedAuditorId", "auditedById")
       WHERE "receivedAt" IS NOT NULL
         AND ("assignedAt" IS NULL OR "assignedAt" > "receivedAt" + interval '10 minutes')
         AND ("auditedAt" IS NULL OR "auditedAt" >= "receivedAt" + interval '10 minutes')
         AND (status = 'SUBMITTED' AND "assignedAuditorId" IS NOT NULL OR "auditedById" IS NOT NULL)`,
  );
  await pg.query('COMMIT');
  console.log(`[prep] element-change items assigned to proposer: ${a.rowCount}; assignedAt aligned to submission: ${b.rowCount}`);
  const u = await pg.query(`SELECT count(*)::int n FROM installations WHERE status='SUBMITTED' AND "assignedAuditorId" IS NULL`);
  console.log(`[prep] unassigned SUBMITTED now: ${u.rows[0].n} (must be 0 — else the red banner shows)`);
} catch (e) {
  await pg.query('ROLLBACK').catch(() => {});
  throw e;
} finally {
  await pg.end();
}
