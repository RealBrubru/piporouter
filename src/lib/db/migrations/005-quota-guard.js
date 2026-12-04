import { TABLES, buildCreateTableSql } from "../schema.js";

const decisions = "quotaEnforcementDecisions";

export default {
  version: 5,
  name: "quota-guard",
  up(db) {
    db.exec(buildCreateTableSql("quotaGuardPolicies", TABLES.quotaGuardPolicies));
    if (!db.all("PRAGMA table_info(quotaEnforcementConnections)").some(column => column.name === "mode")) {
      db.exec(`ALTER TABLE quotaEnforcementConnections ADD COLUMN mode ${TABLES.quotaEnforcementConnections.columns.mode}`);
    }
    const previous = db.all(`PRAGMA table_info(${decisions})`).map(column => column.name);
    // 004's ledger requires strict evidence for every non-denied row. Retain
    // the same table and history, with disjoint constraints for the two modes.
    if (!previous.includes("mode")) {
      const columns = previous.join(", ");
      db.exec(`ALTER TABLE ${decisions} RENAME TO quotaEnforcementDecisions004`);
      db.exec(buildCreateTableSql(decisions, TABLES[decisions]));
      db.exec(`INSERT INTO ${decisions} (${columns}) SELECT ${columns} FROM quotaEnforcementDecisions004`);
      db.exec("DROP TABLE quotaEnforcementDecisions004");
    }
    for (const index of TABLES[decisions].indexes) db.exec(index);
  },
};
