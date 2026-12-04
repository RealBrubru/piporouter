import { TABLES, buildCreateTableSql } from "../schema.js";

export default {
  version: 4,
  name: "quota-enforcement",
  up(db) {
    for (const name of ["quotaEnforcementConnections", "quotaEnforcementEvidence", "quotaEnforcementDecisions"]) {
      const table = TABLES[name];
      db.exec(buildCreateTableSql(name, table));
      for (const index of table.indexes ?? []) db.exec(index);
    }
  },
};
